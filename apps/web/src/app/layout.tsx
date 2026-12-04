import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "XAU/USD — Analisis Pasar Emas & Dampak Berita",
  description: "Sistem informasi pasar XAUUSD, studi event ekonomi, dan analisis sentimen berita.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id" suppressHydrationWarning>
      <body className="bg-ex-bg text-ex-text antialiased h-screen flex flex-col" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
