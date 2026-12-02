import type { Metadata } from "next";
import { JetBrains_Mono, Public_Sans } from "next/font/google";
import "./globals.css";

const publicSans = Public_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "LiTrade — Buku Analisis & Terminal Kuantitatif",
  description:
    "Terminal analisis teknikal, manajemen risiko, backtest 5 tahun, dan opini AI untuk trading saham Indonesia (IDX), saham AS, kripto, dan emas secara disiplin.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html
      lang="id"
      className={`${publicSans.variable} ${jetbrainsMono.variable}`}
    >
      <body className="min-h-screen bg-[#f6f3eb] text-[#14221c] font-sans antialiased selection:bg-[#12231e] selection:text-[#f6f3eb]">
        {children}
      </body>
    </html>
  );
}
