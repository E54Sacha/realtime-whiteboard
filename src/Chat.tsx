import { useEffect, useRef, type FormEvent } from "react";
import { LIMITS, type ChatLine } from "../shared/protocol";

type Props = { lines: ChatLine[]; sending: string[]; onSend: (text: string) => void; onClose: () => void };

export function Chat({ lines, sending, onSend, onClose }: Props) {
  const list = useRef<HTMLOListElement>(null);
  const input = useRef<HTMLInputElement>(null);
  // With braces: recent browsers return a promise from scrollTo, and React would take it for a cleanup function.
  useEffect(() => {
    list.current!.scrollTo(0, list.current!.scrollHeight);
  }, [lines, sending]);
  useEffect(() => {
    input.current!.focus();
  }, []);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = input.current!.value.trim();
    if (text) onSend(text);
    input.current!.value = "";
  };

  return (
    <section className="chat" aria-label="Chat">
      <ol ref={list} aria-live="polite">
        {lines.length + sending.length === 0 && <li className="chat-empty">Nothing yet. What you write is seen by everyone on the board.</li>}
        {lines.map((line) => (
          <li key={line.seq}>
            <b style={{ color: line.color }}>{line.name}</b>
            <time dateTime={new Date(line.at).toISOString()}>
              {new Date(line.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </time>
            <p>{line.text}</p>
          </li>
        ))}
        {sending.map((text, i) => (
          <li key={i} className="chat-sending">
            <b>Sending…</b>
            <p>{text}</p>
          </li>
        ))}
      </ol>
      <form onSubmit={submit}>
        <input ref={input} maxLength={LIMITS.chat} placeholder="Message" aria-label="Message" enterKeyHint="send" autoComplete="off" />
        <button className="button">Send</button>
      </form>
      <button className="chat-close" onClick={onClose} aria-label="Close the chat">
        <svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
    </section>
  );
}
