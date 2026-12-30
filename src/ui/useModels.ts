/** The models a CLI offers. */
import { useEffect, useState } from "react";
import { api } from "../api";
import type { ModelInfo } from "../bindings/ModelInfo";
import type { ProviderId } from "../bindings/ProviderId";
import { NONE } from "../state/store";

/** None until the CLI has answered, and when it cannot; a model can then still be left on auto. */
export function useModels(provider: ProviderId | null | undefined): readonly ModelInfo[] {
  const [models, setModels] = useState<readonly ModelInfo[]>(NONE);
  useEffect(() => {
    let current = true;
    setModels(NONE);
    if (provider) void api.providerModels(provider).then((found) => current && setModels(found), () => undefined);
    return () => {
      current = false;
    };
  }, [provider]);
  return models;
}
