// The one way a picture with transparency becomes a bitmap the preview can upload.
//
// The renderer's textures hold STRAIGHT colour: the picture's own colour, with how see-through it is
// kept beside it. The shader grades and keys that colour and multiplies it by the alpha once, as it
// writes the pixel. createImageBitmap multiplies too unless it is told not to, and WebGL's own
// UNPACK_PREMULTIPLY_ALPHA setting does nothing to an ImageBitmap, so a bitmap made with the default
// options was darkened twice: a logo's shadow, a PNG's soft edge, a lower third's bar, the rim of
// every letter (art-daddy/backlog#117).
//
// A canvas (a title) can only store multiplied colour, so there the browser divides it back; a file
// keeps its own colour. A web view that does not know the option ignores it and draws as before.
export const straightBitmap = (source: ImageBitmapSource): Promise<ImageBitmap> =>
  createImageBitmap(source, { premultiplyAlpha: "none" });
