import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Copy } from 'lucide-react';
import { call } from './bridge';
import { date, time, type Message, type Thread } from './types';
import { AudioMessage, Empty, Loading } from './ui';
import { localDay, type ChatDates } from './chatDates';

export type HistoryFilter = 'all' | 'audio' | 'transcribed';
type Direction = 'older' | 'newer';
type Page = { messages: Message[]; hasMore: boolean };
type History = { messages: Message[]; older: boolean; newer: boolean; target?: string };
type Query = { thread_id: string; kind: HistoryFilter };
type Props = {
  thread: Thread;
  dates: ChatDates;
  around?: number;
  day: string;
  kind: HistoryFilter;
  onLatest: () => void;
  onError: (error: string) => void;
  onTranscribe: (id: string) => void;
};

async function openHistory(query: Query, around?: number): Promise<History> {
  if (around === undefined) {
    const page = await call<Page>('feed', { ...query, direction: 'older' });
    return { messages: page.messages, older: page.hasMore, newer: false };
  }

  // Both bounds are inclusive. Keep the entire target second on the newer side.
  const [before, after] = await Promise.all([
    call<Page>('feed', { ...query, direction: 'older', before: around - 1, limit: 50 }),
    call<Page>('feed', { ...query, direction: 'newer', after: around, limit: 50 }),
  ]);
  return {
    messages: [...before.messages, ...after.messages], older: before.hasMore, newer: after.hasMore,
    target: after.messages[0]?.id ?? before.messages.at(-1)?.id,
  };
}

function groupDays(messages: Message[]) {
  const groups: { day: string; messages: Message[] }[] = [];
  for (const message of messages) {
    const day = localDay(new Date(message.ts * 1000));
    if (day !== groups.at(-1)?.day) groups.push({ day, messages: [] });
    groups.at(-1)!.messages.push(message);
  }
  return groups;
}

const mediaNames: Record<string, string> = {
  image: 'Foto', video: 'Vídeo', sticker: 'Figurinha', document: 'Documento',
  contact: 'Contato', location: 'Localização', gif: 'GIF',
};
const nameColors = ['#996019', '#086e67', '#7453ad', '#b24067', '#286295', '#397335'];
function senderColor(name: string) {
  let value = 0;
  for (const char of name) value = (value * 31 + char.charCodeAt(0)) >>> 0;
  return nameColors[value % nameColors.length];
}

const MessageBubble = memo(function MessageBubble({ message, startsRun, group, target, onError, onTranscribe }:
  Pick<Props, 'onError' | 'onTranscribe'> & {
    message: Message; startsRun: boolean; group: boolean; target: boolean;
  }) {
  const mine = !!message.is_from_me;
  const name = mine ? 'Você' : message.sender_name;
  const copy = message.text || message.transcription_text;
  return <article className={`chat-row ${mine ? 'outgoing' : 'incoming'}${startsRun ? ' starts-run' : ''}`}
    data-target={target || undefined} aria-label={name}>
    <div className="chat-bubble">
      {startsRun && group && !mine && <strong className="sender" style={{ color: senderColor(name) }}>{name}</strong>}
      {message.kind === 'audio' && <AudioMessage message={message} onError={onError} onTranscribe={onTranscribe}/>}
      <div className="chat-text" dir="auto">
        {message.text || (message.kind !== 'audio' && <em>{mediaNames[message.kind] ?? 'Mensagem sem texto'}</em>)}
        <time title={date(message.ts)} dateTime={new Date(message.ts * 1000).toISOString()}>{time(message.ts)}</time>
      </div>
    </div>
    {copy && <button className="copy-message icon-button" title="Copiar mensagem" aria-label="Copiar mensagem"
      onClick={() => navigator.clipboard.writeText(copy).catch(() => onError('Não foi possível copiar.'))}>
      <Copy size={15}/>
    </button>}
  </article>;
});

export default function ConversationHistory({ thread, kind, around, day, dates, onLatest, onError, onTranscribe }: Props) {
  const [history, setHistory] = useState<History>();
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState<Direction>();
  const [away, setAway] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  const pinned = useRef(true);
  const scrollRange = useRef(0);
  const initial = useRef(true);
  const prependHeight = useRef<number | undefined>(undefined);
  const query = useMemo(() => ({ thread_id: thread.id, kind }), [thread.id, kind]);
  const days = useMemo(() => groupDays(history?.messages ?? []), [history?.messages]);

  useEffect(() => {
    let active = true;
    openHistory(query, around).then(data => {
      if (active) setHistory(data);
    }).catch(error => {
      if (active) { setFailed(true); onError(String(error)); }
    });
    return () => { active = false; };
  }, [query, around, onError, attempt]);

  function trackPosition(el: HTMLElement) {
    scrollRange.current = el.scrollHeight - el.clientHeight;
    const remaining = scrollRange.current - el.scrollTop;
    pinned.current = remaining <= 3;
    setAway(remaining > 80);
  }

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el || !history) return;
    if (initial.current) {
      const target = el.querySelector<HTMLElement>('[data-target]');
      if (target) {
        const offset = day ? 44 : Math.max(44, (el.clientHeight - target.offsetHeight) / 2);
        el.scrollTop += target.getBoundingClientRect().top - el.getBoundingClientRect().top - offset;
      } else {
        el.scrollTop = el.scrollHeight;
      }
      initial.current = false;
    } else if (prependHeight.current !== undefined) {
      // Apply the height of prepended rows before paint, even without native scroll anchoring.
      el.scrollTop += el.scrollHeight - prependHeight.current;
      prependHeight.current = undefined;
    }
    busy.current = false;
    trackPosition(el);
  }, [history, day]);

  const ready = !!history?.messages.length;
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
      trackPosition(el);
    });
    resize.observe(el);
    resize.observe(el.firstElementChild!);
    return () => resize.disconnect();
  }, [ready]);

  async function load(direction: Direction) {
    if (!history?.[direction] || busy.current) return;
    const older = direction === 'older';
    const edge = history.messages.at(older ? 0 : -1);
    if (!edge) return;
    busy.current = true;
    setLoading(direction);
    try {
      const page = await call<Page>('feed', { ...query, direction, last: { ts: edge.ts, id: edge.id } });
      const el = viewport.current;
      if (!el) return;
      if (older) prependHeight.current = el.scrollHeight;
      setHistory({
        ...history, [direction]: page.hasMore,
        messages: older ? [...page.messages, ...history.messages] : [...history.messages, ...page.messages],
      });
    } catch (error) {
      if (viewport.current) onError(String(error));
      busy.current = false;
    } finally {
      setLoading(undefined);
    }
  }

  function pageButton(direction: Direction) {
    return history?.[direction] && <button className="history-page" disabled={!!loading} onClick={() => load(direction)}>
      {loading === direction ? 'Carregando…' : direction === 'older' ? 'Mensagens anteriores' : 'Mensagens seguintes'}
    </button>;
  }

  if (failed) return <div className="empty">
    <p>Não foi possível abrir a conversa.</p>
    <button onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>Tentar novamente</button>
  </div>;
  if (!history) return <Loading/>;
  if (!ready) return <Empty title="Nenhuma mensagem nesta seleção"/>;

  return <div className="chat-history">
    {day && !days.some(group => group.day === day) &&
      <div className="date-notice" role="status">Sem mensagens nesta data. Mostrando as mais próximas.</div>}
    <div className="history-viewport" ref={viewport} role="region" aria-label="Histórico de mensagens" tabIndex={0}
      onScroll={event => {
        const el = event.currentTarget;
        // Resizing can emit a scroll event before the ResizeObserver runs.
        if (el.scrollHeight - el.clientHeight !== scrollRange.current) return;
        trackPosition(el);
        if (el.scrollTop < 100 && history.older) void load('older');
        else if (el.scrollHeight - el.scrollTop - el.clientHeight < 100 && history.newer) void load('newer');
      }}>
      <div className="history-track">
        {pageButton('older')}
        {days.map(({ day: key, messages }) => <section key={key} className="chat-day">
          <div className="floating-date"><time dateTime={key} title={date(messages[0].ts)}>{dates.label(key)}</time></div>
          {messages.map((message, i) => {
            const previous = messages[i - 1];
            const startsRun = !previous || previous.is_from_me !== message.is_from_me ||
              previous.sender_name !== message.sender_name || message.ts - previous.ts > 300;
            return <MessageBubble key={message.id} message={message} startsRun={startsRun}
              group={thread.kind === 'group'} target={message.id === history.target}
              onError={onError} onTranscribe={onTranscribe}/>;
          })}
        </section>)}
        {pageButton('newer')}
      </div>
    </div>
    {(away || history.newer) && <button className="jump-latest" title="Ir para a mensagem mais recente"
      aria-label="Ir para a mensagem mais recente" onClick={() => {
        if (around !== undefined) onLatest();
        else if (viewport.current) {
          pinned.current = true;
          viewport.current.scrollTo({ top: viewport.current.scrollHeight,
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
        }
      }}><ChevronDown size={23}/></button>}
  </div>;
}
