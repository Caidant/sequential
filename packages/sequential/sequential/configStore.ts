import { AsyncLocalStorage } from "node:async_hooks";
import type { SequentialConfig } from "@/sequential/configTypes";

const storage = new AsyncLocalStorage<SequentialConfig>();

/** everything which `run` does, also asynchronously, uses the given config */
export function withConfig<Result>(config: SequentialConfig, run: () => Result): Result {
    return storage.run(config, run);
}

/** undefined outside of `withConfig` */
export function storedConfig() {
    return storage.getStore();
}

export function currentConfig(): SequentialConfig {
    return storage.getStore() ?? {};
}
