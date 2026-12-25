/**
 * Instant Chat: ask one CLI about the project without starting a run. The CLI only reads; when the
 * user does not let it read the project, it starts in an empty folder.
 */
import { ArrowUpRight, FolderOpen, MessageCircle, MessageSquarePlus, ArrowUp, Square } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { ChatMessage } from "../bindings/ChatMessage";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { ProviderId } from "../bindings/ProviderId";
import { api } from "../api";
import { t } from "../i18n";
import { TokenNote } from "../tokens/TokenNote";
import type { TokenUse } from "../bindings/TokenUse";
import { rustText } from "../i18n/rust-text";
import { applySuggestion, clearChat, CLIS, isCli, openNoahProgram, pickProject, sendChat, setChatCli, stopChat, useStore } from "../state/store";
import { Confirm, ProviderIcon, formatClock, modelLabel, providerName } from "../ui/common";
import { Select } from "../ui/Select";

/** Whether the CLI may read the project's files; kept between visits, set on the chat page. */
export function useChatShare(): [boolean, (value: boolean) => void] {
  const [share, setShare] = useState(() => localStorage.getItem("noah.chat.share") === "true");
  return [share, (value) => { setShare(value); localStorage.setItem("noah.chat.share", String(value)); }];
}

interface Meta {
  tokens?: TokenUse;
  providerId?: string;
  modelId?: string;
  suggestedTask?: string | null;
}

/** The CLI that answers, with its mark. */
function Answerer({ cli, model }: { cli: ProviderId; model?: string }) {
  const name = providerName(cli);
  return (
    <span className="inline-icon">
      <ProviderIcon provider={cli} />
      {model === undefined ? name : t("chat.answeredBy", { cli: name, model })}
    </span>
  );
}

/** Shown until the first words come, with the time so far: a busy service can take a while. */
function Waiting() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  // The list reads out new text; the ticking seconds are for the eye only.
  return <>{t("chat.writing")}{seconds >= 3 && <span className="hint" aria-hidden="true"> {t("chat.seconds", { count: seconds })}</span>}</>;
}

function Message({ message }: { message: ChatMessage }) {
  const meta = message.meta as Meta;
  const suggestion = typeof meta.suggestedTask === "string" && meta.suggestedTask.trim() !== "" ? meta.suggestedTask : null;
  return (
    <li className="chat-message" data-role={message.role}>
      <div className="chat-meta">
        {message.role === "user" ? (
          <span>{t("chat.you")}</span>
        ) : meta.providerId && isCli(meta.providerId) ? (
          <Answerer cli={meta.providerId} model={modelLabel(meta.modelId ?? "auto")} />
        ) : null}
        <time dateTime={message.createdAt}>{formatClock(message.createdAt)}</time>
        {meta.tokens && <TokenNote use={meta.tokens} />}
      </div>
      <p className="chat-text">{message.role === "error" ? rustText(message.text) : message.text}</p>
      {suggestion && (
        <div className="chat-suggestion">
          <p><strong>{t("chat.suggested")}</strong> {suggestion}</p>
          <button type="button" onClick={() => applySuggestion(suggestion)}><ArrowUpRight size={15} aria-hidden="true" />{t("chat.useSuggested")}</button>
        </div>
      )}
    </li>
  );
}

export function ChatPanel({ share, onShare, picker = false }: { share: boolean; onShare?: (value: boolean) => void; picker?: boolean }) {
  const project = useStore((state) => state.project);
  const messages = useStore((state) => state.chat);
  const sending = useStore((state) => state.chatSending);
  const stream = useStore((state) => state.chatStream);
  const cli = useStore((state) => state.chatCli);
  // Each one keeps its own model, so switching back finds it again.
  const modelSetting = `noah.chat.model.${cli}`;
  const [picked, setPicked] = useState<Record<string, string>>({});
  const model = picked[cli] ?? localStorage.getItem(modelSetting) ?? "auto";
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [text, setText] = useState("");
  const [askClear, setAskClear] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const ids = useId();

  useEffect(() => {
    let current = true;
    setModels([]);
    void api.providerModels(cli).then((list) => { if (current) setModels(list); }, () => undefined);
    return () => { current = false; };
  }, [cli]);

  useEffect(() => {
    const element = list.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [messages, stream]);

  const send = async () => {
    const message = text.trim();
    if (message === "" || sending) return;
    setText("");
    const sent = await sendChat(message, cli, model.trim() || "auto", share);
    if (!sent) setText(message);
  };

  if (!project) {
    return (
      <div className="chat chat-no-project">
        <p>{t("chat.noProject")}</p>
        <div className="cli-actions">
          <button type="button" className="button-primary" onClick={() => void pickProject()}><FolderOpen size={15} aria-hidden="true" />{t("workspace.chooseFolder")}</button>
          <button type="button" onClick={() => void openNoahProgram("chat")}><MessageCircle size={15} aria-hidden="true" />{t("chat.openChat")}</button>
        </div>
      </div>
    );
  }

  return (
    <div className="chat">
      <ol ref={list} className="chat-messages" aria-live="polite" aria-busy={sending}>
        {messages.length === 0 && !sending && <li className="hint chat-empty">{t("chat.empty")}</li>}
        {messages.map((message) => <Message key={message.id} message={message} />)}
        {sending && (
          <li className="chat-message" data-role="assistant" data-writing="">
            <div className="chat-meta"><Answerer cli={cli} /></div>
            <p className="chat-text">{stream || <Waiting />}</p>
          </li>
        )}
      </ol>
      <form className="chat-compose" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <div className="chat-card">
          <label htmlFor={`${ids}-text`} className="visually-hidden">{t("chat.label")}</label>
          <textarea
            id={`${ids}-text`}
            rows={2}
            value={text}
            maxLength={20_000}
            placeholder={t("chat.placeholder")}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              // Enter sends; Shift+Enter makes a new line. Not while an input method is composing a word.
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send();
              }
            }}
          />
          <div className="chat-actions">
            <button type="button" className="chat-tool" disabled={sending || messages.length === 0} onClick={() => setAskClear(true)} title={t("chat.clear")} aria-label={t("chat.clear")}><MessageSquarePlus size={16} aria-hidden="true" /></button>
            {picker ? (
              <>
                <label htmlFor={`${ids}-source`} className="visually-hidden">{t("chat.source")}</label>
                <Select id={`${ids}-source`} className="chat-pick" value={cli} disabled={sending} onChange={(event) => { if (isCli(event.target.value)) setChatCli(event.target.value); }}>
                  {CLIS.map((item) => <option key={item} value={item}>{providerName(item)}</option>)}
                </Select>
                <label htmlFor={`${ids}-model`} className="visually-hidden">{t("chat.model")}</label>
                <Select id={`${ids}-model`} className="chat-pick" value={model} disabled={sending} onChange={(event) => { setPicked({ ...picked, [cli]: event.target.value }); localStorage.setItem(modelSetting, event.target.value); }}>
                  <option value="auto">{t("model.auto")}</option>
                  {models.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                  {model !== "auto" && !models.some((item) => item.id === model) && <option value={model}>{model}</option>}
                </Select>
              </>
            ) : (
              <span className="hint">{t("chat.answeredBy", { cli: providerName(cli), model: modelLabel(model) })}</span>
            )}
            {onShare && (
              <label className="chat-share" title={t("chat.shareHint")}>
                <input type="checkbox" checked={share} onChange={(event) => onShare(event.target.checked)} />
                <span>{t("chat.share")}</span>
              </label>
            )}
            <span className="spacer" />
            {sending ? (
              <button type="button" className="chat-send" onClick={() => void stopChat()} title={t("chat.stop")} aria-label={t("chat.stop")}><Square size={14} aria-hidden="true" /></button>
            ) : (
              <button type="submit" className="chat-send" disabled={text.trim() === ""} title={t("chat.send")} aria-label={t("chat.send")}><ArrowUp size={17} aria-hidden="true" /></button>
            )}
          </div>
        </div>
      </form>
      <Confirm open={askClear} title={t("chat.clearTitle")} confirmLabel={t("chat.clearConfirm")} danger onConfirm={() => { setAskClear(false); void clearChat(); }} onCancel={() => setAskClear(false)}>
        <p>{t("chat.clearBody")}</p>
      </Confirm>
    </div>
  );
}
