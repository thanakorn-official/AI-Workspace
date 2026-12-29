/** How much of each signed-in account's limits is used, side by side. */
import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { UsageView } from "../accounts/UsageView";
import { api, errorText } from "../api";
import type { ProviderId } from "../bindings/ProviderId";
import type { Usage } from "../bindings/Usage";
import { t } from "../i18n";
import { rustText } from "../i18n/rust-text";
import { go } from "../state/store";
import { ProviderIcon, providerName } from "../ui/common";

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
    <section>
      <header className="section-head sub"><h2>{t("quota.title")}</h2><button type="button" disabled={busy} onClick={() => void look()}><RefreshCw size={15} aria-hidden="true" />{busy ? t("cli.checking") : t("cli.checkUsage")}</button></header>
      {error !== "" && <p className="inline-alert" role="alert">{error}</p>}
      {quotas === null && error === "" && <p className="hint" role="status">{t("cli.readingUsage")}</p>}
      {quotas?.length === 0 && <p className="hint">{t("quota.none")} <button type="button" className="link" onClick={() => go("accounts")}>{t("setup.toAccounts")}</button></p>}
      {quotas && quotas.length > 0 && (
        <ul className="quotas">
          {quotas.map(({ provider, account, usage, problem }) => (
            <li key={provider}>
              <h3><ProviderIcon provider={provider} size={20} />{providerName(provider)}{account !== "" && <span className="hint">{account}</span>}</h3>
              {usage ? <UsageView usage={usage} /> : <p className="hint">{problem}</p>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
