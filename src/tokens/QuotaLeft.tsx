/** How much of each signed-in account's limits is used, side by side. */
import { Bones, Button, Empty, IconButton, Problem, Section } from "@noah/ui";
import { KeyRound, RefreshCw } from "@noah/ui/signs";
import { useCallback, useEffect, useState } from "react";
import { Limits } from "../accounts/Limits";
import { api, errorText } from "../api";
import type { ProviderId } from "../bindings/ProviderId";
import type { Usage } from "../bindings/Usage";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { go } from "../state/store";
import { ProviderLogo, providerName } from "../ui/common";

interface Quota {
  provider: ProviderId;
  account: string;
  usage: Usage | null;
  problem: string;
}

export function QuotaLeft() {
  const [quotas, setQuotas] = useState<Quota[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const look = useCallback(async () => {
    setBusy(true);
    try {
      const signedIn = (await api.providerStatus()).filter((status) => status.signIn?.signedIn === true);
      setQuotas(await Promise.all(signedIn.map(async ({ provider, accounts }): Promise<Quota> => {
        const account = accounts.accounts.length > 1 ? (accounts.accounts.find((item) => item.id === accounts.activeId)?.name ?? "") : "";
        try {
          return { provider, account, usage: await api.providerUsage(provider), problem: "" };
        } catch (reason) {
          return { provider, account, usage: null, problem: rustText(errorText(reason)) };
        }
      })));
      setError("");
    } catch (reason) {
      setError(rustText(errorText(reason)));
    }
    setBusy(false);
  }, []);
  useEffect(() => { void look(); }, [look]);
  return (
    <Section title={t("quota.title")} actions={<IconButton small kind="quiet" icon={RefreshCw} turning={busy} disabled={busy} name={t("cli.checkUsage")} onClick={() => void look()} />}>
      {error !== "" && <Problem>{error}</Problem>}
      {quotas === null && error === "" && <Bones count={1} label={t("cli.readingUsage")} />}
      {quotas?.length === 0 && <Empty title={t("quota.none")}><Button icon={KeyRound} onClick={() => go("accounts")}>{t("setup.toAccounts")}</Button></Empty>}
      {quotas && quotas.length > 0 && (
        <ul className="clis quotas">
          {quotas.map(({ provider, account, usage, problem }) => (
            <li key={provider} className="cli">
              <h3 className="with-logo"><ProviderLogo provider={provider} size={20} />{providerName(provider)}{account !== "" && <small>{account}</small>}</h3>
              {usage ? <Limits usage={usage} /> : <p className="nothing">{problem}</p>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}
