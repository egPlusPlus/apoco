import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import './globals.css';
import './primitives.css';

export const metadata: Metadata = { title: 'Apoco' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
