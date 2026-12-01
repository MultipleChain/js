import { describe, it, expect, vi } from 'vitest'

import ERC20 from '../resources/ERC20.json'
import ERC721 from '../resources/ERC721.json'
import { AbiCoder, Interface, zeroPadValue } from 'ethers'
import { Provider } from '../src/services/Provider'
import type { Transaction } from '../src/models/Transaction'
import { TransactionTypeEnum } from '@multiplechain/types'
import { NftTransaction } from '../src/models/NftTransaction'
import { CoinTransaction } from '../src/models/CoinTransaction'
import { TokenTransaction } from '../src/models/TokenTransaction'
import { TransactionListener } from '../src/services/TransactionListener'

const sender = '0x1111111111111111111111111111111111111111'
const receiver = '0x2222222222222222222222222222222222222222'
const contract = '0x3333333333333333333333333333333333333333'
const hash = '0x' + 'a'.repeat(64)

const coinTransfer = { hash, from: sender, to: receiver, data: '0x', value: 1500000n }

const tokenTransfer = {
    ...coinTransfer,
    to: contract,
    value: 0n,
    data: new Interface(ERC20).encodeFunctionData('transfer', [receiver, 25000000n])
}

const nftTransfer = {
    ...tokenTransfer,
    data: new Interface(ERC721).encodeFunctionData('transferFrom', [sender, receiver, 7n])
}

// A provider whose RPC and websocket are stubs. Every network has its own transactions, and its
// own decimals for the coin and for the contract at the same address.
const createProvider = (id: number, decimals: number, response: object | null): any => {
    const provider: any = new Provider({
        id,
        rpcUrl: 'http://127.0.0.1:1',
        wsUrl: 'ws://127.0.0.1:1',
        explorerUrl: `https://explorer-${id}.test/`,
        nativeCurrency: { symbol: 'COIN', decimals }
    })
    const { ethers } = provider
    const receipt = response === null ? null : { status: 1 }

    ethers.getTransaction = vi.fn(async () => response)
    ethers.getTransactionReceipt = vi.fn(async () => receipt)
    ethers.getByteCode = vi.fn(async (address: string) => (address === contract ? '0x60' : '0x'))
    ethers.jsonRpc.send = vi.fn(async () => ({
        transactions: response === null ? [] : [response]
    }))
    ethers.jsonRpc.waitForTransaction = vi.fn(async () => receipt)
    // Answers decimals() of the token and getApproved(1) of the NFT
    ethers.jsonRpc.call = vi.fn(async () =>
        AbiCoder.defaultAbiCoder().encode(['uint8'], [decimals])
    )
    ethers.connectWebSocket = vi.fn(async () => ({
        on: (_event: unknown, callback: unknown) => {
            provider.emit = callback
        },
        off: () => {}
    }))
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
    return { listener, received }
}

describe('Transaction Listener - two networks at once', () => {
    const log = { transactionHash: hash, topics: [zeroPadValue(sender, 32)] }
    const cases: Array<[string, TransactionTypeEnum, object, object, unknown]> = [
        ['General', TransactionTypeEnum.GENERAL, { signer: sender }, coinTransfer, hash],
        ['Contract', TransactionTypeEnum.CONTRACT, { address: contract }, tokenTransfer, log],
        ['Coin', TransactionTypeEnum.COIN, { receiver, amount: 1.5 }, coinTransfer, 1],
        [
            'Token',
            TransactionTypeEnum.TOKEN,
            { address: contract, receiver, amount: 25 },
            tokenTransfer,
            log
        ],
        ['NFT', TransactionTypeEnum.NFT, { address: contract, nftId: 7 }, nftTransfer, log]
    ]

    it.each(cases)('%s', async (_name, type, filter, transaction, event) => {
        const firstProvider = createProvider(1, 6, transaction)
        const first = await listen(firstProvider as Provider, type, filter)
        // The transaction does not exist on the second network
        const secondProvider = createProvider(56, 18, null)
        const second = await listen(secondProvider as Provider, type, filter)

        expect(Provider.instance).toBe(secondProvider)

        await firstProvider.emit(event)
        await secondProvider.emit(event).catch(() => {})

        expect(first.received.map((tx: Transaction) => tx.id)).toEqual([hash])
        expect(second.received).toEqual([])

        const [received] = first.received
        expect(received.provider).toBe(firstProvider)
        expect((await received.getData()).response).toBe(transaction)
        expect(received.getUrl()).toBe('https://explorer-1.test/tx/' + hash)
        expect(secondProvider.ethers.getTransactionReceipt).not.toHaveBeenCalled()

        first.listener.stop()
        second.listener.stop()
    })

    it('Without provider', async () => {
        const provider = createProvider(1, 6, coinTransfer)
        const listener = new TransactionListener(TransactionTypeEnum.COIN, { receiver })
        const received: Transaction[] = []
        await listener.on((transaction) => received.push(transaction))
        await provider.emit(1)

        expect(listener.provider).toBe(provider)
        expect(received[0].provider).toBe(provider)
        expect(new CoinTransaction(hash).provider).toBe(provider)

        listener.stop()
    })
})

describe('Transaction Listener - a node that is behind', () => {
    const log = { transactionHash: hash, topics: [zeroPadValue(sender, 32)] }
    const cases: Array<[string, TransactionTypeEnum, object, object, unknown, string]> = [
        ['Coin', TransactionTypeEnum.COIN, { receiver }, coinTransfer, 1, 'send'],
        [
            'Token',
            TransactionTypeEnum.TOKEN,
            { address: contract, receiver },
            tokenTransfer,
            log,
            'getTransaction'
        ]
    ]

    it.each(cases)('%s', async (_name, type, filter, transaction, event, method) => {
        vi.useFakeTimers()
        try {
            const provider = createProvider(1, 6, transaction)
            const source = method === 'send' ? provider.ethers.jsonRpc : provider.ethers
            source[method]
                .mockImplementationOnce(async () => null)
                .mockImplementationOnce(async () => {
                    throw new Error('rate limited')
                })
            const { listener, received } = await listen(provider as Provider, type, filter)
            const done = provider.emit(event)
            await vi.advanceTimersByTimeAsync(4_000)
            await done
            expect(received.map((tx: Transaction) => tx.id)).toEqual([hash])
            listener.stop()
        } finally {
            vi.useRealTimers()
        }
    })

    it('stop ends the reads', async () => {
        vi.useFakeTimers()
        try {
            const provider = createProvider(1, 6, coinTransfer)
            provider.ethers.jsonRpc.send = vi.fn(async () => null)
            const { listener } = await listen(provider as Provider, TransactionTypeEnum.COIN, {
                receiver
            })
            const done = provider.emit(1)
            await vi.advanceTimersByTimeAsync(0)
            listener.stop()
            await vi.advanceTimersByTimeAsync(20_000)
            await done
            expect(provider.ethers.jsonRpc.send).toHaveBeenCalledTimes(1)
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('Transaction Listener - a receiver with code', () => {
    const cases: Array<[string, string, string, boolean]> = [
        ['a plain send to a contract wallet is told', contract, '0x', true],
        ['a call to a contract is not', contract, '0xa9059cbb', false],
        ['a send with data to an account without code is told', receiver, '0x1234', true]
    ]

    it.each(cases)('%s', async (_name, to, input, told) => {
        const transfer = { ...coinTransfer, to, input }
        const provider = createProvider(1, 6, transfer)
        const { listener, received } = await listen(
            provider as Provider,
            TransactionTypeEnum.COIN,
            {
                receiver: to
            }
        )
        await provider.emit(1)
        expect(received.length).toBe(told ? 1 : 0)
        listener.stop()
    })
})

describe('Transaction Listener - a transaction that ethers cannot parse', () => {
    it('does not hide the others in its block', async () => {
        const foreign = {
            hash: '0x' + 'b'.repeat(64),
            from: sender,
            to: contract,
            type: '0x4',
            authorizationList: [{ yParity: '0x2', r: '0x1', s: '0x1' }]
        }
        const provider = createProvider(1, 6, coinTransfer)
        provider.ethers.jsonRpc.send = vi.fn(async () => ({
            transactions: [foreign, coinTransfer]
        }))
        const { listener, received } = await listen(
            provider as Provider,
            TransactionTypeEnum.COIN,
            { receiver }
        )
        await provider.emit(1)
        expect(received.map((tx: Transaction) => tx.id)).toEqual([hash])
        expect(provider.ethers.jsonRpc.send).toHaveBeenCalledWith('eth_getBlockByNumber', [
            '0x1',
            true
        ])
        listener.stop()
    })
})

describe('Transactions - two networks at once', () => {
    it('Token amount', async () => {
        const firstProvider = createProvider(1, 6, tokenTransfer)
        const transaction = new TokenTransaction(hash, firstProvider as Provider)
        const secondProvider = createProvider(56, 18, null)

        expect(await transaction.getAmount()).toBe(25)
        expect(secondProvider.ethers.jsonRpc.call).not.toHaveBeenCalled()
    })

    it('NFT type', async () => {
        const firstProvider = createProvider(1, 6, nftTransfer)
        // getApproved(1) answers on the first network only
        firstProvider.ethers.jsonRpc.call = vi.fn(async () => zeroPadValue(receiver, 32))
        const transaction = new NftTransaction(hash, firstProvider as Provider)
        const secondProvider = createProvider(56, 18, null)
        secondProvider.ethers.jsonRpc.call = vi.fn(async () => {
            throw new Error('no contract')
        })

        expect(await transaction.getType()).toBe(TransactionTypeEnum.NFT)
    })
})
