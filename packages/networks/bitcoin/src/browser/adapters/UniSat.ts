import icons from './icons'
import type { WalletProvider } from '../Wallet'
import { WalletPlatformEnum } from '@multiplechain/types'
import type { Provider } from '../../services/Provider'
import type { WalletAdapterInterface } from '@multiplechain/types'

declare global {
    interface Window {
        unisat: {
            _isConnected: boolean
            getAccounts: () => Promise<string[]>
            requestAccounts: () => Promise<string[]>
            signMessage: (message: string) => Promise<string>
            getNetwork: () => Promise<string>
            switchNetwork: (network: string) => Promise<void>
            getChain?: () => Promise<{ enum: string; name: string; network: string }>
            switchChain?: (
                chain: string
            ) => Promise<{ enum: string; name: string; network: string }>
            on: (event: string, callback: (data: any) => void) => void
            sendBitcoin: (to: string, amount: number) => Promise<string>
        }
    }
}

const UniSat: WalletAdapterInterface<Provider, WalletProvider> = {
    id: 'unisat',
    name: 'UniSat',
    icon: icons.UniSat,
    platforms: [WalletPlatformEnum.BROWSER],
    downloadLink: 'https://unisat.io/download',
    isDetected: () => Boolean(window.unisat?.requestAccounts),
    isConnected: async () => window?.unisat?._isConnected ?? false,
    connect: async (provider?: Provider): Promise<WalletProvider> => {
        const testnet = provider !== undefined && provider?.isTestnet()

        const walletProvider: WalletProvider = {
            on: window.unisat.on,
            signMessage: window.unisat.signMessage,
            sendBitcoin: window.unisat.sendBitcoin,
            getAddress: async () => {
                return (await window.unisat.getAccounts())[0]
            }
        }

        await window.unisat.requestAccounts()

        // UniSat opens one approval window at a time ("Unable to open approval window" otherwise),
        // so the chain is switched only when the wallet is on another one, and through switchChain
        // where the extension has it (switchNetwork knows only livenet and testnet).
        const unisat = window.unisat
        if (unisat.getChain !== undefined && unisat.switchChain !== undefined) {
            const chain = testnet ? 'BITCOIN_TESTNET' : 'BITCOIN_MAINNET'
            if ((await unisat.getChain()).enum !== chain) {
                await unisat.switchChain(chain)
            }
        } else {
            const network = testnet ? 'testnet' : 'livenet'
            if ((await unisat.getNetwork()) !== network) {
                await unisat.switchNetwork(network)
            }
        }

        return walletProvider
    }
}

export default UniSat
