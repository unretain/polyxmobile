// The in-app checkout sheet intercepts this URL and closes itself, so this page
// only renders if it is opened somewhere else.
export default function PayDone() {
  return <main className="min-h-dvh bg-[#0a0a0a]" />;
}
