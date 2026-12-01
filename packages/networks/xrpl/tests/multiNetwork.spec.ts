import { describe, it, expect, vi } from 'vitest'

import { Provider } from '../src/services/Provider'
import type { Transaction } from '../src/models/Transaction'
import { TransactionTypeEnum } from '@multiplechain/types'
import { CoinTransaction } from '../src/models/CoinTransaction'
import { TransactionListener } from '../src/services/TransactionListener'

const sender = 'rSender'
const receiver = 'rReceiver'
const hash = 'A'.repeat(64)

const transfer = {
    Account: sender,
    Destination: receiver,
    Amount: 1500000,
    meta: { TransactionResult: 'tesSUCCESS' }
}

const event = { hash, tx_json: { Account: sender, Destination: receiver } }

// A provider whose RPC and websocket are stubs. Every network has its own transactions.
const createProvider = (testnet: boolean, transaction: object | null): any => {
    const provider: any = new Provider({ testnet })
    provider.rpc = {
        getTransaction: vi.fn(async () => {
            if (transaction === null) {
                throw new Error('Unexpected request')
            }
            return transaction
        })
    }
    provider.ws = {
        isConnected: () => true,
        disconnect: async () => {},
        request: async () => ({}),
        removeListener: () => {},
        off: () => {},
        on: (name: string, callback: unknown) => {
            if (name === 'transaction') {
                provider.emit = callback
            }
        }
    }
    return provider
}

const listen = async (
    provider: Provider | undefined,
    type: TransactionTypeEnum,
    filter: object
): Promise<any> => {
    const received: Transaction[] = []
    const listener = new TransactionListener(type, filter, provider)
    await listener.on((transaction) => received.push(transaction as Transaction))
    await vi.waitFor(() => {
        expect((listener.provider as any).emit).toBeDefined()
    })
    return { listener, received }
}

describe('Transaction Listener - two networks at once', () => {
    const cases: Array<[string, TransactionTypeEnum, object]> = [
        ['General', TransactionTypeEnum.GENERAL, { signer: sender }],
        ['Coin', TransactionTypeEnum.COIN, { receiver }],
        ['Coin with amount', TransactionTypeEnum.COIN, { receiver, amount: 1.5 }]
    ]

    it.each(cases)('%s', async (_name, type, filter) => {
        const mainnet = createProvider(false, transfer)
        const first = await listen(mainnet as Provider, type, filter)
        // The transaction does not exist on the second network
        const testnet = createProvider(true, null)
        const second = await listen(testnet as Provider, type, filter)

        expect(Provider.instance).toBe(testnet)

        await mainnet.emit(event)

        expect(first.received.map((tx: Transaction) => tx.id)).toEqual([hash])
        expect(second.received).toEqual([])
        expect(first.received[0].provider).toBe(mainnet)
        expect(await first.received[0].getData()).toBe(transfer)
        expect(first.received[0].getUrl()).toBe('https://livenet.xrpl.org/transactions/' + hash)
        expect(testnet.rpc.getTransaction).not.toHaveBeenCalled()

        first.listener.stop()
        second.listener.stop()
    })

    it('Coin amount', async () => {
        const mainnet = createProvider(false, transfer)
        const { listener, received } = await listen(mainnet as Provider, TransactionTypeEnum.COIN, {
            receiver
        })
        createProvider(true, null)

        await mainnet.emit(event)

        expect(await received[0].getAmount()).toBe(1.5)

        listener.stop()
    })

    it('Without provider', async () => {
        const provider = createProvider(false, transfer)
        const { listener, received } = await listen(undefined, TransactionTypeEnum.COIN, {
            receiver
        })
        await provider.emit(event)

        expect(listener.provider).toBe(provider)
        expect(received[0].provider).toBe(provider)
        expect(new CoinTransaction(hash).provider).toBe(provider)

        listener.stop()
    })
})
