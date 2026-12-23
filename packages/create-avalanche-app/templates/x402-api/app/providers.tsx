"use client";

import { ThemeProvider } from "next-themes";
import type { ReactNode } from "react";

// This app sells an API, so it connects no wallet: the client pays, and the
// address that receives the money is X402_PAY_TO on the server.
export function Providers({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      {children}
    </ThemeProvider>
  );
}
