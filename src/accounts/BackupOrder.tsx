/** The CLIs that take over work when the one an agent uses cannot be used. Every change is kept at once. */
import { Box, Button, Field, IconButton, Item, Section, Tile } from "@noah/ui";
import { ArrowDown, ArrowUp, Plus, X } from "@noah/ui/signs";
import { useEffect, useState } from "react";
import { api } from "../api";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { PriorityEntry } from "../bindings/PriorityEntry";
import type { ProviderId } from "../bindings/ProviderId";
import { t } from "../i18n";
import { attempt, CLIS } from "../state/store";
import { ProviderLogo, providerName } from "../ui/common";

/** The model it uses then: any name may be typed, and those the CLI knows are offered. Empty leaves it to the CLI.
 *  Kept when the field is left. */
function ModelField({ entry, onModel }: { entry: PriorityEntry; onModel: (model: string) => void }) {
  const kept = entry.modelId === "auto" ? "" : entry.modelId;
  const [text, setText] = useState(kept);
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  useEffect(() => setText(kept), [kept]);
  const look = () => {
    if (models === null) void api.providerModels(entry.providerId).then(setModels, () => setModels([]));
  };
  const keep = () => {
    const model = text.trim();
    setText(model);
    if (model !== kept) onModel(model || "auto");
  };
  return (
    <Field label={t("backup.modelFor", { cli: providerName(entry.providerId) })} value={text} placeholder={t("model.auto")} suggestions={(models ?? []).filter(({ id }) => id !== "auto").map(({ id, name }) => [id, name] as const)}
      onFocus={look} onChange={(event) => setText(event.target.value)} onBlur={keep} onKeyDown={(event) => event.key === "Enter" && keep()} />
  );
}

export function BackupOrder() {
  const [order, setOrder] = useState<PriorityEntry[] | null>(null);
  useEffect(() => {
    void attempt(() => api.backupOrder()).then((found) => found && setOrder(found));
  }, []);
  if (!order) return null;
  const save = async (next: PriorityEntry[]) => {
    const before = order;
    setOrder(next);
    const saved = await attempt(() => api.saveBackupOrder(next));
    setOrder(saved ?? before);
  };
  const move = (from: number, by: number) => {
    const next = [...order];
    next.splice(from + by, 0, ...next.splice(from, 1));
    void save(next);
  };
  const missing: ProviderId[] = CLIS.filter((cli) => !order.some((entry) => entry.providerId === cli));
  return (
    <Section title={t("backup.title")} hint={t("backup.intro")}>
      <div id="backup-order">
        {order.length === 0 ? <p className="nothing">{t("backup.empty")}</p> : (
          <Box label={t("backup.title")}>
            {order.map((entry, at) => {
              const cli = providerName(entry.providerId);
              return (
                <Item key={entry.providerId} picture={<Tile><ProviderLogo provider={entry.providerId} size={22} /></Tile>} title={`${at + 1}. ${cli}`}
                  end={<>
                    <ModelField entry={entry} onModel={(modelId) => void save(order.map((item, index) => (index === at ? { ...item, modelId } : item)))} />
                    <span className="ui-actions">
                      <IconButton small kind="quiet" icon={ArrowUp} name={t("backup.up", { cli })} disabled={at === 0} onClick={() => move(at, -1)} />
                      <IconButton small kind="quiet" icon={ArrowDown} name={t("backup.down", { cli })} disabled={at === order.length - 1} onClick={() => move(at, 1)} />
                      <IconButton small kind="quiet" icon={X} name={t("backup.removeCli", { cli })} onClick={() => void save(order.filter((_, index) => index !== at))} />
                    </span>
                  </>} />
              );
            })}
          </Box>
        )}
      </div>
      {missing.length > 0 && <div className="ui-actions">{missing.map((cli) => <Button key={cli} icon={Plus} onClick={() => void save([...order, { providerId: cli, modelId: "auto" }])}>{t("backup.add", { cli: providerName(cli) })}</Button>)}</div>}
    </Section>
  );
}
