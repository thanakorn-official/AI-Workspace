/** What used tokens, the most first: its name, a bar, the number, and its share of the whole. */
import { t } from "../i18n";
import { short } from "./TokenNote";

export interface Bar { key: string; name: string; under?: string; used: number; share?: number; open?: () => void }

export function Bars({ name, rows, most }: { name: string; rows: readonly Bar[]; most: number }) {
  const shares = rows.some((row) => row.share !== undefined);
  return (
    <table className="bars">
      <thead><tr><th scope="col">{name}</th><th scope="col">{t("tokens.used")}</th>{shares && <th scope="col">{t("work.share")}</th>}</tr></thead>
      <tbody>
        {rows.map(({ key, name: title, under, used, share, open }) => {
          const percent = (share ?? 0) * 100;
          return (
            <tr key={key}>
              <th scope="row">
                {open ? <button type="button" onClick={open}>{title}</button> : <span>{title}</span>}
                {under && <small title={under}>{under}</small>}
                <i aria-hidden="true"><b style={{ width: `${(used / most) * 100}%` }} /></i>
              </th>
              <td>{short(used)}</td>
              {shares && <td>{percent < 1 ? "<1" : Math.round(percent)}%</td>}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
