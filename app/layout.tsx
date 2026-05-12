import type { Metadata } from "next";
import "./globals.css";
import { Providers } from "./providers"; // Import the file you just made

export const metadata: Metadata = {
  title: "Web3 Chat",
  description: "Decentralized messaging app",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>
        {/* Wrap children in Providers */}
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
