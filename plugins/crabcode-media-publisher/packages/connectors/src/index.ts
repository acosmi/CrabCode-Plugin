import type { PlatformContentType, PublisherAdapter } from "../../connector-sdk/src/types.ts";
import { WeChatOfficialAdapter } from "./wechat.ts";
import { WeiboOfficialAdapter } from "./weibo.ts";
import { ToutiaoEdgeAdapter } from "./toutiao-edge.ts";

export { WeChatOfficialAdapter } from "./wechat.ts";
export { WeiboOfficialAdapter } from "./weibo.ts";
export { ToutiaoEdgeAdapter } from "./toutiao-edge.ts";

export class ConnectorRegistry {
  readonly #byContentType = new Map<PlatformContentType, PublisherAdapter>();

  constructor(adapters?: PublisherAdapter[]) {
    const list = adapters ?? [
      new WeChatOfficialAdapter(),
      new WeiboOfficialAdapter(),
      new ToutiaoEdgeAdapter(),
    ];
    for (const adapter of list) {
      for (const ct of adapter.descriptor().contentTypes) {
        this.#byContentType.set(ct, adapter);
      }
    }
  }

  get(contentType: PlatformContentType): PublisherAdapter | undefined {
    return this.#byContentType.get(contentType);
  }

  listDescriptors() {
    const seen = new Set<string>();
    const out = [];
    for (const adapter of this.#byContentType.values()) {
      const desc = adapter.descriptor();
      if (seen.has(desc.id)) continue;
      seen.add(desc.id);
      out.push(desc);
    }
    return out;
  }
}
