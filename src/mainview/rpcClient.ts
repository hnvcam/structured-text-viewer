import { Electroview } from "electrobun/view";
import type { AppRPC } from "../shared/rpc";

const electroview = new Electroview({
  rpc: Electroview.defineRPC<AppRPC>({
    // The default is 1 s, which decoding a large Parquet column can exceed.
    maxRequestTime: 30000,
    handlers: {
      requests: {},
      messages: {
        directorySelected: ({ dirPath }) => {
          window.dispatchEvent(
            new CustomEvent("directorySelected", { detail: { dirPath } })
          );
        },
      },
    },
  }),
});

export const rpc = electroview.rpc!;
