"use client";

import { ConnectButton } from '@rainbow-me/rainbowkit';
import { useAccount } from 'wagmi';
import ChatInterface from './ChatInterface';

export default function Home() {
  // This hook checks if a wallet is currently connected
  const { isConnected } = useAccount();

  return (
    <main className="flex min-h-screen flex-col items-center justify-center p-8 bg-gray-950 text-white">
      <div className="z-10 w-full max-w-5xl items-center justify-center font-mono text-sm flex flex-col gap-6">
        
        <div className="text-center">
          <h1 className="text-5xl font-bold mb-4">Web3 Chat</h1>
          <p className="text-gray-400 text-lg">Connect your wallet to access your decentralized inbox.</p>
        </div>

        {/* The RainbowKit Connect Button */}
        <ConnectButton />

        {/* Only show the chat interface IF the wallet is connected */}
        {isConnected && <ChatInterface />}
        
      </div>
    </main>
  );
}