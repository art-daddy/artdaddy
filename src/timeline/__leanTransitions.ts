// Today's text read back from the transition masks (leanTransitions.ts), shared by the two lanes that compare a masked graph with it:
//   leanTransitions.test.ts        - the text: a masked graph read back is the graph staging builds (its dip line pinned to staging's own)
//   leanTransitions.smoke.e2e.ts   - the pixels: a masked graph and its read-back give the same frames through the shipped ffmpeg
// It lives in its own module so importing it does not drag one lane's tests into the other's run.

/** A clip that took the mask: its picture merged with its one-row mask stream. */
export const CLIP_MASK = /\[xfpic\d+\]\[xfmask\d+\]blend=c3_mode=darken:enable=/g;
/** A dip whose colour layer took the mask. */
export const DIP_MASK = /format=gbrap\[dipc\w+\]/g;
/** An expression worked out for every sample of a full frame: a clip's alpha `geq`, a dip's RGBA colour layer. */
export const FULL_FRAME_GEQ = /a='alpha\(X,Y\)\*|format=rgba,geq=/g;

export const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

/** The graph with every mask read back into the `geq` it replaced: the transition's in the picture's alpha stage, the dip's colour layer as one
 *  RGBA `geq`. A graph without masks comes back unchanged. */
export function todaysText(graph: string): string {
  return graph
    .replace(
      /format=yuva420p\[xfpic(\d+)\];color=c=black:s=(\d+)x1:r=[^:]+:d=[\d.]+,setpts=PTS(?:[-+]\d+)?,format=yuva420p,geq=lum=0:a='255\*([^']+)',scale=\2:\d+:flags=neighbor\[xfmask\1\];\[xfpic\1\]\[xfmask\1\]blend=c3_mode=darken:enable='(lt\(t,[-\d.]+\))':eof_action=pass/g,
      (_, _i, _w, factor: string, window: string) =>
        `format=yuva420p,geq=lum='lum(X,Y)':cb='cb(X,Y)':cr='cr(X,Y)':a='alpha(X,Y)*${factor}':enable='${window}'`,
    )
    .replace(
      /color=c=(black|white):s=(\d+)x(\d+):(r=[^:]+:d=[\d.]+,setpts=PTS\+\d+),format=gbrap\[dipc(\w+)\];color=c=black:s=\2x1:\4,format=gray,geq=lum='255\*([^']+)',scale=\2:\3:flags=neighbor\[dipm\5\];\[dipc\5\]\[dipm\5\]alphamerge\[dip\5\]/g,
      (_, colour: string, w: string, h: string, timing: string, label: string, ramp: string) => {
        const v = colour === "white" ? "255" : "0";
        return `color=c=black:s=${w}x${h}:${timing},format=rgba,geq=r='${v}':g='${v}':b='${v}':a='255*${ramp}'[dip${label}]`;
      },
    );
}

/** Every mask one frame early (picture frame k merged with the mask worked out for frame k + 1): the fault a mask stamped one frame off would
 *  make. The shift comes after the row is worked out: before it, the row would follow its new time and only the mask's last frame would move. */
export const masksEarly = (text: string): string =>
  text.replace(
    /(,scale=\d+:\d+:flags=neighbor)(\[(?:xfmask|dipm)\w+\])/g,
    (_, scale: string, label: string) => `${scale},setpts=PTS-1${label}`,
  );
