import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Aurum — XAU/USD Terminal",
  description:
    "Terminal riset makro XAU/USD, proyeksi dampak berita real-time, event study, dan asisten riset kuantitatif Hermes AI.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="id" data-ui="dark" suppressHydrationWarning>
      <body className="bg-ui-canvas text-ui-ink antialiased h-screen flex flex-col" suppressHydrationWarning>
        {children}
      </body>
    </html>
  );
}
