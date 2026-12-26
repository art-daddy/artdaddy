// Dev-only worker of __probeStream.ts: the preview's own worker, whose open pictures are counted. The order matters: the
// count has to be in place before the preview starts. Not part of the build.
import "./__probeOpenPictures";
import "./previewWorker";
