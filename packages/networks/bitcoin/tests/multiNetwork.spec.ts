import { afterEach, describe, it, expect, vi } from 'vitest'

import axios from 'axios'
import { Provider } from '../src/services/Provider'
import type { Transaction } from '../src/models/Transaction'
import { TransactionTypeEnum } from '@multiplechain/types'
import { CoinTransaction } from '../src/models/CoinTransaction'
import { TransactionListener } from '../src/services/TransactionListener'

const sender = 'sender-address'
const receiver = 'receiver-address'
const txid = 'a'.repeat(64)

const transfer = {
    txid,
    vin: [{ prevout: { scriptpubkey_address: sender } }],
    vout: [{ scriptpubkey_address: receiver, value: 150000000 }],
    status: { confirmed: true, block_height: 1 }
}

const mainnetApi = 'https://blockstream.info/api/'

// The transaction exists on mainnet only
const get = vi.spyOn(axios, 'get').mockImplementation(async (url: string) => {
    if (url === mainnetApi + 'tx/' + txid) {
        return { data: transfer }
    }
    throw new Error('Unexpected request: ' + url)
})

// A started listener whose websocket is a stub
const listen = (provider: Provider | undefined, type: TransactionTypeEnum, filter: object): any => {
    const received: Transaction[] = []
    const listener: any = new TransactionListener(type, filter, provider)
    listener.webSocket = { readyState: 1, send: () => {}, close: () => {} }
    listener.callbacks.push((transaction: Transaction) => received.push(transaction))
    listener.start()
    return { listener, received }
}

afterEach(() => {
    get.mockClear()
})

describe('Transaction Listener - two networks at once', () => {
    const cases: Array<[string, TransactionTypeEnum, object]> = [
        ['General', TransactionTypeEnum.GENERAL, { signer: sender }],
        ['Coin', TransactionTypeEnum.COIN, { receiver, amount: 1.5 }]
    ]

    it.each(cases)('%s', async (_name, type, filter) => {
        const mainnet = new Provider({ testnet: false })
        const { listener, received } = listen(mainnet, type, filter)
        const testnet = new Provider({ testnet: true })
        const second = listen(testnet, type, filter)

        expect(Provider.instance).toBe(testnet)

        listener.onData({ 'address-transactions': [transfer] })

        expect(received.map((tx: Transaction) => tx.id)).toEqual([txid])
        expect(second.received).toEqual([])
        expect(received[0].provider).toBe(mainnet)
        expect(await received[0].getData()).toBe(transfer)
        expect(received[0].getUrl()).toBe('https://blockstream.info/tx/' + txid)

        listener.stop()
        second.listener.stop()
    })

    it('Coin amount', async () => {
        const mainnet = new Provider({ testnet: false })
        const { listener, received } = listen(mainnet, TransactionTypeEnum.COIN, { receiver })
        const testnet = new Provider({ testnet: true })

        listener.onData({ 'address-transactions': [transfer] })

        expect(Provider.instance).toBe(testnet)
        expect(await received[0].getAmount(receiver)).toBe(1.5)
        expect(get.mock.calls.map(([url]) => url)).not.toContain(
            'https://blockstream.info/testnet/api/tx/' + txid
        )

        listener.stop()
    })

    it('Without provider', () => {
        const provider = new Provider({ testnet: false })
        const { listener, received } = listen(undefined, TransactionTypeEnum.COIN, { receiver })

        listener.onData({ 'address-transactions': [transfer] })

        expect(listener.provider).toBe(provider)
        expect(received[0].provider).toBe(provider)
        expect(new CoinTransaction(txid).provider).toBe(provider)

        listener.stop()
    })
})
