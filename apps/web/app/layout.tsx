import type { Metadata } from "next";
import "./globals.css";
export const metadata: Metadata = { title: "ORBIT | Your digital life. Your context. Your control.", description: "Keep important information from your digital life organised, searchable and yours." };
export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) { return <html lang="en"><body>{children}</body></html>; }
