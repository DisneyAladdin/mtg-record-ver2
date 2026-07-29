import { Lato } from "next/font/google";
import "./globals.css";

const lato = Lato({
  subsets: ["latin"],
  weight: ["400", "700", "900"],
  variable: "--font-lato",
  display: "swap",
});

export const metadata = {
  title: "Box Notes — Box AI for Meeting",
  description: "A standalone demo that generates meeting minutes in real time with Box AI.",
};

export default function RootLayout({ children }) {
  return (
    <html lang="en" className={lato.variable}>
      <body>{children}</body>
    </html>
  );
}
