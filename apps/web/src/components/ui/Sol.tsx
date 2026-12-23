/** The Solana mark, sized to sit in a line of text. */
export function Sol({ className = "h-3 w-3" }: { className?: string }) {
  return <img src="/solana-logo.png" alt="SOL" className={`inline-block shrink-0 rounded-full align-[-0.125em] ${className}`} />;
}
