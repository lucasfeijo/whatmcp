// Use local calendar days, including days that are not 24 hours long.
const fullDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'long' });
const shortDate = new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short' });
const clock = new Intl.DateTimeFormat('pt-BR', { hour: '2-digit', minute: '2-digit' });

export function localDay(date: Date) {
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function chatDates(now: Date) {
  const today = localDay(now);
  const previous = new Date(now);
  previous.setDate(previous.getDate() - 1);
  const yesterday = localDay(previous);
  return {
    label(day: string) {
      if (day === today) return 'Hoje';
      if (day === yesterday) return 'Ontem';
      return fullDate.format(new Date(day + 'T12:00:00'));
    },
    lastMessage(ts: number) {
      const when = new Date(ts * 1000);
      const day = localDay(when);
      if (day === today) return clock.format(when);
      return day === yesterday ? 'Ontem' : shortDate.format(when);
    },
  };
}
export type ChatDates = ReturnType<typeof chatDates>;
