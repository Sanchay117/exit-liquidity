// web3.js and our client use Node's Buffer; give the browser one before they load.
import { Buffer } from "buffer";

const g = globalThis as unknown as { Buffer?: typeof Buffer };
g.Buffer ??= Buffer;
