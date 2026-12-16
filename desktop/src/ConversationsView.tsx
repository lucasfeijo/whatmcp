import { useEffect, useState } from 'react';
import { CalendarDays, Search, X } from 'lucide-react';
import { call } from './bridge';
import { date, number, type Thread } from './types';
import { Avatar, Empty, Loading } from './ui';
import { chatDates, localDay, type ChatDates } from './chatDates';
import ConversationHistory, { type HistoryFilter } from './ConversationHistory';

type Props = {
  threads: Thread[];
  initial?: { id: string; ts?: number };
  onSelect: (id: string) => void;
  onError: (s: string) => void;
  onTranscribe: (id: string) => void;
  onSearch: (id: string) => void;
};

const filters = [
  ['all', 'Todas'], ['audio', 'Áudios'], ['transcribed', 'Com transcrição'],
] as const;

function useChatDates() {
  const [dates, setDates] = useState(() => chatDates(new Date()));
  useEffect(() => {
    const next = new Date();
    next.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => setDates(chatDates(new Date())), next.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [dates]);
  return dates;
}

export default function ConversationsView({ threads, initial, onSelect, ...actions }: Props) {
  const [filter, setFilter] = useState('');
  const [rows, setRows] = useState<Thread[]>(threads);
  const [other, setOther] = useState<Thread>();
  const [unavailable, setUnavailable] = useState<string>();
  const [first] = useState(threads[0]?.id);
  const selected = initial?.id ?? first ?? threads[0]?.id;
  const current = threads.find(t => t.id === selected) ??
    (other?.id === selected ? other : undefined);
  const dates = useChatDates();
  const query = filter.trim();
  const { onError } = actions;

  // Search the archive as well as the 300 recent conversations in App.
  // Its periodic refresh should not reset the selection or the reading position.
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      call<Thread[]>('threads', { query, preview: true })
        .then(result => { if (active) setRows(result); })
        .catch(error => { if (active) onError(String(error)); });
    }, query ? 150 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [query, threads[0]?.id, threads[0]?.last_ts, onError]);

  // Search and Activity can also link directly to an older thread.
  useEffect(() => {
    if (!selected || current) return;
    let active = true;
    call<Thread[]>('threads', { query: selected }).then(result => {
      if (!active) return;
      const match = result.find(t => t.id === selected);
      if (match) setOther(match);
      else setUnavailable(selected);
    }).catch(error => { if (active) { setUnavailable(selected); onError(String(error)); } });
    return () => { active = false; };
  }, [selected, current, onError]);

  return <section className="conversations-page">
    <aside className="thread-list">
      <h1>Conversas</h1>
      <label className="small-search">
        <Search size={17}/>
        <input aria-label="Filtrar conversas" placeholder="Pesquisar conversas" maxLength={300}
          value={filter} onChange={event => setFilter(event.target.value)}/>
        {filter && <button className="icon-button" aria-label="Limpar filtro" onClick={() => setFilter('')}><X size={16}/></button>}
      </label>
      <div className="thread-rows">
        {rows.map(thread => {
          const title = thread.title || thread.id;
          return <button key={thread.id} className="thread-row" aria-current={selected === thread.id}
            onClick={() => { setOther(thread); onSelect(thread.id); }}>
            <Avatar name={title} group={thread.kind === 'group'}/>
            <span className="thread-summary">
              <span className="thread-heading">
                <strong title={title}>{title}</strong>
                <time title={date(thread.last_ts)}>{dates.lastMessage(thread.last_ts)}</time>
              </span>
              <span className="thread-preview" dir="auto">{thread.preview ?? `${number(thread.msg_count)} mensagens`}</span>
            </span>
          </button>;
        })}
        {!rows.length && <Empty title="Nenhuma conversa encontrada"/>}
      </div>
    </aside>
    {current
      ? <ThreadPane key={current.id} thread={current} dates={dates} target={initial?.ts} {...actions}/>
      : selected && unavailable === selected ? <Empty title="Conversa indisponível neste arquivo"/>
      : selected ? <Loading/> : <Empty title="Seu arquivo ainda não tem conversas"
          detail="Sincronize uma fonte ou selecione um arquivo existente em Ajustes."/>}
  </section>;
}

function ThreadPane({ thread, dates, target, onSearch, onTranscribe, onError }:
  Pick<Props, 'onSearch' | 'onTranscribe' | 'onError'> & { thread: Thread; dates: ChatDates; target?: number }) {
  const [kind, setKind] = useState<HistoryFilter>('all');
  const [day, setDay] = useState('');
  const [useTarget, setUseTarget] = useState(true);
  const around = day ? new Date(day + 'T00:00:00').getTime() / 1000 : useTarget ? target : undefined;
  const title = thread.title || thread.id;

  function navigate(value: string) {
    setDay(value);
    setUseTarget(false);
  }

  return <div className="conversation-main">
    <header className="conversation-header">
      <Avatar name={title} group={thread.kind === 'group'}/>
      <div>
        <h2 title={title}>{title}</h2>
        <p title={`Histórico de ${date(thread.first_ts)} a ${date(thread.last_ts)}`}>
          {thread.kind === 'group' ? 'Grupo' : 'Conversa individual'} · {number(thread.msg_count)} {thread.msg_count === 1 ? 'mensagem' : 'mensagens'}
        </p>
      </div>
      <button className="icon-button" title="Buscar nesta conversa" aria-label="Buscar nesta conversa"
        onClick={() => onSearch(thread.id)}><Search size={20}/></button>
    </header>
    <div className="conversation-toolbar">
      <div className="text-tabs" role="group" aria-label="Filtrar mensagens">
        {filters.map(([id, label]) =>
          <button key={id} aria-pressed={kind === id} onClick={() => setKind(id)}>{label}</button>)}
      </div>
      <label className={day ? 'date-picker chosen' : 'date-picker'}>
        <CalendarDays size={16}/>
        <span>{day ? day.split('-').reverse().join('/') : 'Ir para data'}</span>
        <input type="date" aria-label="Ir para data" title="Ir para data" value={day}
          min={localDay(new Date(thread.first_ts * 1000))} max={localDay(new Date(thread.last_ts * 1000))}
          onClick={event => event.currentTarget.showPicker?.()}
          onChange={event => navigate(event.target.value)}/>
      </label>
      {day && <button className="icon-button" aria-label="Limpar data" onClick={() => navigate('')}><X size={16}/></button>}
    </div>
    <ConversationHistory key={`${kind}-${around ?? 'latest'}`} thread={thread} dates={dates} kind={kind}
      around={around} day={day} onLatest={() => navigate('')} onError={onError} onTranscribe={onTranscribe}/>
  </div>;
}
