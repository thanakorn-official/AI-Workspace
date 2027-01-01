/**
 * Instant Chat: ask one CLI about the project without starting a run. The CLI only reads; when the
 * user does not let it read the project, it starts in an empty folder.
 */
import { Bubble, Button, Empty, IconButton, Latest, Moai, Select, Switch, Thinking, useFollow } from "@noah/ui";
import { Markdown } from "@noah/ui/markdown";
import { ArrowDown, ArrowUp, Check, Copy, FolderOpen, MessageSquarePlus, Square, SquareArrowOutUpRight } from "@noah/ui/signs";
import { workspace as statue } from "@noah/ui/statues/workspace";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import type { ChatMessage } from "../bindings/ChatMessage";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { TokenUse } from "../bindings/TokenUse";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { applySuggestion, clearChat, CLIS, isCli, openLink, openNoahProgram, pickProject, sendChat, setChatCli, stopChat, useStore } from "../state/store";
import { TokenNote } from "../tokens/TokenNote";
import { Confirm, ProviderLogo, formatClock, modelLabel, modelOptions, providerName } from "../ui/common";

interface Meta {
  tokens?: TokenUse;
  providerId?: string;
  modelId?: string;
  suggestedTask?: string | null;
}

/** Whether the CLI may read the project's files; kept between visits. */
function useShare(): [boolean, (value: boolean) => void] {
  const [share, setShare] = useState(() => localStorage.getItem("noah.chat.share") === "true");
  return [share, (value) => { setShare(value); localStorage.setItem("noah.chat.share", String(value)); }];
}


function Answer({ text }: { text: string }) {
  // The page is drawn afresh in another language, so the words stay the same for as long as this is here.
  const copy = useMemo(() => ({ name: t("chat.copy"), done: t("chat.copied"), icon: Copy, doneIcon: Check }), []);
  return <Markdown text={text} copy={copy} onLink={openLink} />;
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
  return <Thinking>{t("chat.writing")}{seconds >= 3 && <span aria-hidden="true"> {t("chat.seconds", { count: seconds })}</span>}</Thinking>;
}

function Message({ message }: { message: ChatMessage }) {
  const meta = message.meta as Meta;
  if (message.role === "user") return <li data-role="user"><Bubble title={formatClock(message.createdAt)}>{message.text}</Bubble></li>;
  const suggestion = typeof meta.suggestedTask === "string" && meta.suggestedTask.trim() !== "" ? meta.suggestedTask : null;
  const cli = meta.providerId && isCli(meta.providerId) ? meta.providerId : null;
  return (
    <li data-role={message.role}>
      {message.role === "error" ? <p className="ui-problem">{rustText(message.text)}</p> : <Answer text={message.text} />}
      {suggestion && (
        <div className="suggestion">
          <p><b>{t("chat.suggested")}</b> {suggestion}</p>
          <Button small onClick={() => applySuggestion(suggestion)}>{t("chat.useSuggested")}</Button>
        </div>
      )}
      <p className="by">
        {cli && <span className="with-logo"><ProviderLogo provider={cli} size={15} />{providerName(cli)}{meta.modelId && meta.modelId !== "auto" && ` ${modelLabel(meta.modelId)}`}</span>}
        <time dateTime={message.createdAt}>{formatClock(message.createdAt)}</time>
        {meta.tokens && <TokenNote use={meta.tokens} />}
      </p>
    </li>
  );
}

/** Beside the name of the chat, once something was said: forgets it all and begins again. */
export function NewChat({ bare }: { bare?: boolean }) {
  const some = useStore((state) => state.project !== null && state.chat.length > 0);
  const sending = useStore((state) => state.chatSending);
  const [asking, setAsking] = useState(false);
  if (!some) return null;
  const button = { id: "chat-new", icon: MessageSquarePlus, disabled: sending, onClick: () => setAsking(true) };
  return (
    <>
      {bare ? <IconButton small kind="quiet" {...button} name={t("chat.clear")} /> : <Button short {...button}>{t("chat.clear")}</Button>}
      {asking && <Confirm danger title={t("chat.clearTitle")} does={t("chat.clearConfirm")} onConfirm={() => { setAsking(false); void clearChat(); }} onCancel={() => setAsking(false)}>{t("chat.clearBody")}</Confirm>}
    </>
  );
}

export function ChatPanel() {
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
  const [share, setShare] = useShare();
  const asked = messages.findLastIndex((message) => message.role === "user");
  const { talk, far, toEnd } = useFollow<HTMLDivElement>(`${project} ${asked}`, [messages, sending, stream]);
  const field = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let current = true;
    setModels([]);
    void api.providerModels(cli).then((found) => { if (current) setModels(found); }, () => undefined);
    return () => { current = false; };
  }, [cli]);
  // As tall as its text; the style sheet sets the limit.
  useLayoutEffect(() => {
    if (!field.current) return;
    field.current.style.height = "auto";
    field.current.style.height = `${field.current.scrollHeight}px`;
  }, [text]);

  const send = async () => {
    const message = text.trim();
    if (message === "" || sending) return;
    setText("");
    const sent = await sendChat(message, cli, model.trim() || "auto", share);
    if (!sent) setText(message);
  };

  if (!project) {
    return (
      <Empty picture={<Moai of={statue} size={124} />} title={t("chat.noProject")} text={t("chat.noProjectHint")}>
        <Button kind="primary" icon={FolderOpen} onClick={() => void pickProject()}>{t("workspace.chooseFolder")}</Button>
        <Button icon={SquareArrowOutUpRight} onClick={() => void openNoahProgram("chat")}>{t("chat.openChat")}</Button>
      </Empty>
    );
  }
  return (
    <div className="chat" id="chat">
      <div ref={talk} className="chat-list" role="log" tabIndex={0} aria-label={t("chat.messages")} aria-busy={sending}>
        {messages.length === 0 && !sending ? <div className="chat-empty"><p>{t("chat.empty")}</p><Moai of={statue} unit="clamp(30px, 9cqi, 46px)" /></div> : (
          <ol>
            {messages.map((message) => <Message key={message.id} message={message} />)}
            {sending && <li data-role="assistant" data-writing="">{stream ? <Answer text={stream} /> : <Waiting />}</li>}
          </ol>
        )}
        {far && <Latest icon={ArrowDown} name={t("chat.latest")} run={toEnd} />}
      </div>
      <form className="chat-box" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        <textarea ref={field} id="chat-text" rows={1} value={text} maxLength={20_000} aria-label={t("chat.label")} placeholder={t("chat.placeholder")} title={t("chat.keys")}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends; Shift+Enter makes a new line. Not while an input method is composing a word.
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            void send();
          }} />
        <Switch label={t("chat.share")} {...(!share && { hint: t("chat.shareHint") })} on={share} onChange={setShare} />
        <div className="ui-actions">
          <Select bare name="cli" label={t("chat.source")} value={cli} disabled={sending} options={CLIS.map((item) => [item, providerName(item)] as const)} onPick={setChatCli} />
          <Select bare name="model" label={t("chat.model")} value={model} disabled={sending} options={modelOptions(models, model)} onPick={(next) => { setPicked({ ...picked, [cli]: next }); localStorage.setItem(modelSetting, next); }} />
          <span className="gap" />
          {sending
            ? <IconButton id="chat-stop" icon={Square} name={t("chat.stop")} onClick={() => void stopChat()} />
            : <IconButton id="chat-send" type="submit" kind="primary" icon={ArrowUp} name={t("chat.send")} disabled={text.trim() === ""} />}
        </div>
      </form>
    </div>
  );
}
