// Minimal ambient types for the mp4box.js surface the preview uses (the package
// ships no .d.ts). Everything is exposed on the default export (UMD).
declare module "mp4box" {
  export interface MP4ArrayBuffer extends ArrayBuffer {
    fileStart: number;
  }
  export interface MP4VideoTrackInfo {
    id: number;
    codec: string;
    timescale: number;
    duration: number;
    nb_samples: number;
    video: { width: number; height: number };
    /** The track header's display matrix (tkhd), read SIGNED: a b u / c d v / x y w. */
    matrix?: Int32Array;
  }
  export interface MP4Info {
    videoTracks: MP4VideoTrackInfo[];
    duration: number;
    timescale: number;
    /** The moov declares movie fragments (an `mvex`). */
    isFragmented: boolean;
  }
  export interface MP4Sample {
    is_sync: boolean;
    cts: number;
    dts: number;
    duration: number;
    timescale: number;
    data: Uint8Array;
    number: number;
  }
  export interface DataStream {
    buffer: ArrayBuffer;
  }
  export interface DataStreamCtor {
    new (buffer?: ArrayBuffer, byteOffset?: number, endianness?: number): DataStream;
    BIG_ENDIAN: number;
  }
  export interface CodecBox {
    write(stream: DataStream): void;
    /** Where the box begins in the file, its header's length and its whole length, as mp4box parsed it. */
    start: number;
    hdr_size: number;
    size: number;
  }
  /** How much of the stored picture is meant to be seen, each side as a fraction. */
  export interface MP4CleanAperture {
    cleanApertureWidthN: number;
    cleanApertureWidthD: number;
    cleanApertureHeightN: number;
    cleanApertureHeightD: number;
  }
  export interface StsdEntry {
    avcC?: CodecBox;
    hvcC?: CodecBox;
    vpcC?: CodecBox;
    av1C?: CodecBox;
    clap?: MP4CleanAperture;
  }
  /** An entry of the sample table mp4box builds from the moov, BEFORE any media bytes are
   *  appended: where the sample lives in the file rather than its contents. */
  export interface MP4SampleInfo {
    is_sync: boolean;
    cts: number;
    dts: number;
    duration: number;
    timescale: number;
    offset: number;
    size: number;
    number: number;
    moof_number?: number;
  }
  export interface MP4Fragment {
    start: number;
    trafs: Array<{
      tfhd: { track_id: number; flags: number; base_data_offset: number };
      truns: Array<{ flags: number; sample_count: number; data_offset: number }>;
    }>;
  }
  /** One entry of a track's edit list: a stretch of the track that is shown (`media_time` in the track's ticks, its
   *  length in the movie's), or with `media_time` -1 a stretch of nothing. */
  export interface MP4Edit {
    segment_duration: number;
    media_time: number;
    media_rate_integer: number;
    media_rate_fraction: number;
  }
  export interface MP4Track {
    mdia: { minf: { stbl: { stsd: { entries: StsdEntry[] } } } };
    edts?: { elst?: { entries: MP4Edit[] } };
    samples: MP4SampleInfo[];
  }
  export interface MP4File {
    onReady: ((info: MP4Info) => void) | null;
    onError: ((e: string) => void) | null;
    onSamples: ((id: number, user: unknown, samples: MP4Sample[]) => void) | null;
    appendBuffer(data: MP4ArrayBuffer): number;
    start(): void;
    stop(): void;
    flush(): void;
    setExtractionOptions(id: number, user?: unknown, opts?: { nbSamples?: number }): void;
    getTrackById(id: number): MP4Track;
    moofs: MP4Fragment[];
    /** The movie header's display matrix (mvhd) is read UNSIGNED by mp4box: -1.0 arrives as 2^32 - 65536. */
    moov?: { mvhd?: { matrix?: Uint32Array } };
  }
  export interface MP4BoxStatic {
    createFile(): MP4File;
    DataStream: DataStreamCtor;
  }
  const MP4Box: MP4BoxStatic;
  export default MP4Box;
}
