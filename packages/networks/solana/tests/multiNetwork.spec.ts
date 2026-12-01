import { afterEach, describe, it, expect, vi } from 'vitest'

import { createServer, type Server } from 'node:http'
import { createHash } from 'node:crypto'
import { type AddressInfo } from 'node:net'
import { sleep } from '@multiplechain/utils'
import { Provider } from '../src/services/Provider'
import type { Transaction } from '../src/models/Transaction'
import { TransactionTypeEnum } from '@multiplechain/types'
import { CoinTransaction } from '../src/models/CoinTransaction'
import { TransactionListener } from '../src/services/TransactionListener'
import { Keypair, SystemProgram, type Logs, type PublicKey } from '@solana/web3.js'
import { TOKEN_PROGRAM_ID } from '@solana/spl-token'

const key = (): PublicKey => Keypair.generate().publicKey

const sender = key()
const receiver = key()
const mint = key()
const tokenAccount = key()

const parsedTransaction = (programId: PublicKey, parsed: object): object => ({
    slot: 1,
    meta: { err: null, fee: 5000, postTokenBalances: [] },
    transaction: {
        message: {
            accountKeys: [{ pubkey: sender, signer: true }],
            instructions: [{ programId, parsed }]
        }
    }
})

const coinTransfer = parsedTransaction(SystemProgram.programId, {
    type: 'transfer',
    info: { source: sender.toBase58(), destination: receiver.toBase58(), lamports: 1500000000 }
})

const tokenTransfer = (uiAmount: number, decimals: number): object =>
    parsedTransaction(TOKEN_PROGRAM_ID, {
        type: 'transferChecked',
        info: {
            mint: mint.toBase58(),
            authority: sender.toBase58(),
            destination: tokenAccount.toBase58(),
            tokenAmount: { uiAmount, decimals }
        }
    })

const contractCall = parsedTransaction(key(), { type: 'call', info: {} })

// A provider whose connection is replaced with stubs. Every network has its own transactions.
const createProvider = (testnet: boolean, transaction: object | null): any => {
    const provider: any = new Provider({
        testnet,
        rpcUrl: 'http://127.0.0.1:1',
        wsUrl: 'ws://127.0.0.1:1'
    })
    provider.web3 = {
        ...provider.web3,
        onLogs: vi.fn((_filter: unknown, callback: (logs: Logs) => unknown) => {
            provider.emitLogs = callback
            return 1
        }),
        removeOnLogsListener: vi.fn(async () => {}),
        getParsedTransaction: vi.fn(async () => transaction),
        getParsedAccountInfo: vi.fn(async (account: PublicKey) => ({
            value: account.equals(mint)
                ? { owner: TOKEN_PROGRAM_ID, data: { program: 'spl-token' } }
                : { data: { parsed: { info: { owner: receiver.toBase58() } } } }
        }))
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
    await sleep(0)
    return { listener, received }
}

describe('Transaction Listener - two networks at once', () => {
    const cases: Array<[string, TransactionTypeEnum, object, object]> = [
        ['General', TransactionTypeEnum.GENERAL, {}, coinTransfer],
        [
            'General with signer',
            TransactionTypeEnum.GENERAL,
            { signer: sender.toBase58() },
            coinTransfer
        ],
        ['Contract', TransactionTypeEnum.CONTRACT, {}, contractCall],
        [
            'Coin',
            TransactionTypeEnum.COIN,
            { receiver: receiver.toBase58(), amount: 1.5 },
            coinTransfer
        ],
        [
            'Token',
            TransactionTypeEnum.TOKEN,
            { address: mint.toBase58(), receiver: receiver.toBase58(), amount: 25 },
            tokenTransfer(25, 6)
        ],
        [
            'NFT',
            TransactionTypeEnum.NFT,
            { address: mint.toBase58(), nftId: mint.toBase58() },
            tokenTransfer(1, 0)
        ]
    ]

    it.each(cases)('%s', async (_name, type, filter, transaction) => {
        const mainnet = createProvider(false, transaction)
        const first = await listen(mainnet as Provider, type, filter)
        // The transaction does not exist on the second network
        const testnet = createProvider(true, null)
        const second = await listen(testnet as Provider, type, filter)

        expect(Provider.instance).toBe(testnet)

        await mainnet.emitLogs({ signature: 'a' })
        await testnet.emitLogs({ signature: 'b' })

        expect(first.received.map((tx: Transaction) => tx.id)).toEqual(['a'])
        expect(first.received[0].provider).toBe(mainnet)
        expect(await first.received[0].getData()).toBe(transaction)
        expect(testnet.web3.getParsedTransaction).not.toHaveBeenCalledWith('a', expect.anything())

        // Only the unfiltered general listener does not read the transaction
        if (second.received.length > 0) {
            expect(second.received[0].provider).toBe(testnet)
        }

        first.listener.stop()
        second.listener.stop()
    })

    it('Without provider', async () => {
        const provider = createProvider(false, coinTransfer)
        const listener = new TransactionListener(TransactionTypeEnum.COIN, {
            receiver: receiver.toBase58()
        })
        const received: Transaction[] = []
        await listener.on((transaction) => received.push(transaction))
        await provider.emitLogs({ signature: 'a' })

        expect(listener.provider).toBe(provider)
        expect(received[0].provider).toBe(provider)
        expect(new CoinTransaction('a').provider).toBe(provider)

        listener.stop()
    })
})

describe('Transaction Listener - stop', () => {
    let server: Server | undefined
    let provider: Provider | undefined
    let attempts = 0
    let sockets: any[] = []

    const serve = async (accept: boolean): Promise<Provider> => {
        attempts = 0
        sockets = []
        server = createServer()
        server.on('upgrade', (request, socket) => {
            attempts++
            socket.on('error', () => {})
            if (!accept) {
                socket.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n')
                return
            }
            sockets.push(socket)
            const hash = createHash('sha1')
                .update(
                    String(request.headers['sec-websocket-key']) +
                        '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
                )
                .digest('base64')
            // Answers nothing but a close frame
            socket.on('data', (data: Buffer) => {
                for (let i = 0; i < data.length; ) {
                    if ((data[i] & 0x0f) === 0x08) {
                        socket.end(Buffer.from([0x88, 0x00]))
                        return
                    }
                    const length = data[i + 1] & 0x7f
                    i += length === 126 ? 8 + data.readUInt16BE(i + 2) : 6 + length
                }
            })
            socket.write(
                'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n' +
                    `Connection: Upgrade\r\nSec-WebSocket-Accept: ${hash}\r\n\r\n`
            )
        })
        await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as AddressInfo
        vi.spyOn(console, 'error').mockImplementation(() => {})
        provider = new Provider({
            rpcUrl: `http://127.0.0.1:${port}`,
            wsUrl: `ws://127.0.0.1:${port}`
        })
        return provider
    }

    const waitFor = async (condition: () => boolean): Promise<void> => {
        for (let i = 0; i < 100 && !condition(); i++) {
            await sleep(50)
        }
        expect(condition()).toBe(true)
    }

    const createListener = (): TransactionListener<any, any, any> =>
        new TransactionListener(TransactionTypeEnum.COIN, { receiver: key().toBase58() }, provider)

    afterEach(() => {
        vi.restoreAllMocks()
        sockets.forEach((socket) => socket.destroy())
        server?.close()
    })

    it('Ends a websocket that never opened', async () => {
        await serve(false)
        const listener = createListener()
        await listener.on(() => {})
        await waitFor(() => attempts >= 2)

        listener.stop()
        const stopped = attempts
        await sleep(2500)

        expect(attempts - stopped).toBe(0)
    })

    it('Ends a websocket that is still connecting', async () => {
        await serve(false)
        const listener = createListener()
        await listener.on(() => {})

        listener.stop()
        await sleep(1500)

        expect(attempts).toBe(0)
        expect(console.error).not.toHaveBeenCalled()
    })

    it('Keeps a connection that another listener uses', async () => {
        const { web3 } = await serve(false)
        const first = createListener()
        const second = createListener()
        await first.on(() => {})
        await second.on(() => {})
        await waitFor(() => attempts >= 1)

        first.stop()
        expect(provider?.web3).toBe(web3)
        const stopped = attempts
        await waitFor(() => attempts > stopped)

        second.stop()
        expect(provider?.web3).not.toBe(web3)
        const ended = attempts
        await sleep(2500)
        expect(attempts - ended).toBe(0)
    })

    it('A listener started later connects again', async () => {
        await serve(false)
        const first = createListener()
        await first.on(() => {})
        await waitFor(() => attempts >= 1)
        first.stop()

        const stopped = attempts
        const second = createListener()
        await second.on(() => {})
        // The first attempt and at least one automatic retry
        await waitFor(() => attempts >= stopped + 2)
        second.stop()
    })

    it('Closes an open websocket whose subscribe was never answered', async () => {
        await serve(true)
        const listener = createListener()
        await listener.on(() => {})
        await waitFor(() => sockets.length === 1)
        await sleep(200)

        listener.stop()
        await waitFor(() => sockets[0].destroyed)
        await sleep(1500)

        expect(attempts).toBe(1)
    })

    it('Ends the connection that dropped before stop', async () => {
        await serve(true)
        const listener = createListener()
        await listener.on(() => {})
        await waitFor(() => sockets.length === 1)
        await sleep(200)

        // The endpoint goes away: the socket drops, later attempts are refused
        server?.removeAllListeners('upgrade')
        let refused = 0
        server?.on('upgrade', (_request, socket) => {
            refused++
            socket.on('error', () => {})
            socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n')
        })
        sockets[0].destroy()
        await waitFor(() => refused >= 2)

        listener.stop()
        const stopped = refused
        await sleep(2500)

        expect(refused - stopped).toBe(0)
    })
})
