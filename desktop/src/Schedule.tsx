import { useRef, useState } from 'react';
import { Clock3 } from 'lucide-react';
import { call } from './bridge';
import type { Overview, Schedule } from './types';

const stateLabels = {
  running: 'Em andamento',
  done: 'Concluída',
  failed: 'Falhou',
  skipped: 'Ignorada',
  partial: 'Concluída em parte',
};

export function ScheduleSummary({schedule}: {schedule: Schedule}) {
  const {enabled, installed, last} = schedule;
  const mode = !enabled ? 'Desativada' : installed ? 'A cada 2 horas' : 'Agente ausente';
  return <div className="schedule-summary" role="status">
    <Clock3 size={18} aria-hidden="true"/>
    <div>
      <strong>Sincronização automática · {mode}</strong>
      {!installed && <p>Instale o agente do WhatMCP para sincronizar em segundo plano.</p>}
      {last ? <>
        <p>Última execução · <time>{new Date(last.finishedAt ?? last.startedAt).toLocaleString('pt-BR', {
          dateStyle: 'short', timeStyle: 'short',
        })}</time> · <span className={last.state}>{stateLabels[last.state]}</span></p>
        {last.detail && <p>{last.detail}</p>}
      </> : enabled && installed && <p>Aguardando a primeira execução.</p>}
    </div>
  </div>;
}

type Props = {
  schedule: Schedule;
  profile: string;
  unsaved: boolean;
  refresh: () => Promise<void>;
  onError: (error: string) => void;
};

export function ScheduleSettings({schedule, profile, unsaved, refresh, onError}: Props) {
  const [saving, setSaving] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const {enabled, installed} = schedule;
  const canEnable = installed && !enabled && !unsaved;
  async function save(next: boolean) {
    if (saving || (next && !canEnable)) return;
    dialog.current?.close();
    setSaving(true);
    try {
      await call('set-schedule', {enabled: next});
      await refresh();
    } catch (error) {
      onError(String(error));
    } finally {
      setSaving(false);
    }
  }

  return <>
    <ScheduleSummary schedule={schedule}/>
    <p>O agente atualiza este perfil mesmo com a janela fechada. A cada execução, usa o método de transcrição configurado e gera embeddings se houver uma chave da OpenAI.</p>
    <p>A autorização de 5 minutos só é necessária para coletas manuais e pelo MCP.</p>
    {unsaved && !enabled && <p>Salve ou descarte as alterações antes de ativar a sincronização automática.</p>}
    <button disabled={saving || (!enabled && !canEnable)}
      onClick={() => enabled ? void save(false) : dialog.current?.showModal()}>
      {saving ? 'Salvando…' : enabled ? 'Desativar sincronização automática' : 'Ativar a cada 2 horas'}
    </button>
    <dialog ref={dialog} className="modal schedule-dialog" aria-labelledby="schedule-title">
      <h2 id="schedule-title">Sincronizar este perfil a cada 2 horas?</h2>
      <code className="path-block">{profile}</code>
      <p>O WhatMCP vai importar mensagens e áudios em segundo plano, sem pedir confirmação a cada execução. Você pode desativar a coleta em Ajustes → Sincronização.</p>
      <p>O agente usa o método de transcrição configurado. Com uma chave da OpenAI, a busca por significado envia trechos de texto para gerar embeddings. A transcrição via GPT envia áudios. Esses serviços podem gerar custos.</p>
      <div className="button-row">
        <button onClick={() => dialog.current?.close()}>Cancelar</button>
        <button className="primary" disabled={saving || !canEnable} onClick={() => void save(true)}>Autorizar neste perfil</button>
      </div>
    </dialog>
  </>;
}
