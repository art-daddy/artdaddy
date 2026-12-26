// Dev-only: counts the pictures this worker's decoders give out and nobody has closed yet, and adds the two numbers to
// the worker's last word, `disposed`. Imported before the preview itself, by __probeStreamWorker.ts. Not part of the build.
import type { PreviewScope } from "./previewRuntime";

/** How many pictures the decoders gave out, and how many of them are open. */
export interface OpenPictures {
  given: number;
  open: number;
}

const count: OpenPictures = { given: 0, open: 0 };

const { VideoDecoder: Decoder } = self;
// A web view without one is left as it is: the preview says so by itself.
if (Decoder)
  self.VideoDecoder = class extends Decoder {
    constructor({ output, error }: VideoDecoderInit) {
      super({
        error,
        output: (picture) => {
          count.given++;
          count.open++;
          const close = picture.close.bind(picture);
          let closed = false;
          picture.close = () => {
            if (!closed) count.open--;
            closed = true;
            close();
          };
          output(picture);
        },
      });
    }
  };

const worker = self as unknown as PreviewScope;
const say = worker.postMessage.bind(worker);
worker.postMessage = (message, transfer = []) =>
  say(message.type === "disposed" ? { ...message, ...count } : message, transfer);
