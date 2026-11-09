package com.cany38.turkify;

import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.media.MediaMuxer;
import android.util.Log;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;

/**
 * Combines an MP4 video stream and an M4A/AAC audio stream into a single MP4 file.
 *
 * Uses Android built-in MediaExtractor and MediaMuxer APIs to remux elementary
 * streams directly into an MP4 container at full I/O speed with zero transcoding overhead.
 */
public final class TurkifyMediaMuxer {
    private static final String TAG = "TurkifyMediaMuxer";
    private static final int DEFAULT_BUFFER_CAPACITY = 4 * 1024 * 1024; // 4MB fallback buffer
    // Cost is per sample, not per byte: a 2.5 h video takes minutes at any quality,
    // so the bar keeps moving through this stretch and a cancel still lands.
    private static final int PROGRESS_START = 70;
    private static final int PROGRESS_END = 99;
    private static final int PROGRESS_EVERY_SAMPLES = 2048;

    private TurkifyMediaMuxer() {}

    public static void main(String[] args) {
        if (args.length < 3) {
            System.err.println("Usage: TurkifyMediaMuxer <videoPath> <audioPath> <outputPath>");
            System.exit(1);
        }
        try {
            mux(args[0], args[1], args[2], null);
            System.out.println("MUX_RESULT=true");
            System.exit(0);
        } catch (IOException error) {
            System.out.println("MUX_RESULT=false " + error.getMessage());
            System.exit(2);
        }
    }

    /**
     * Remuxes videoPath and audioPath into outputPath.
     *
     * @param videoPath path to video file (e.g. H.264 mp4)
     * @param audioPath path to audio file (e.g. AAC m4a)
     * @param outputPath destination path for muxed mp4
     * @param reporter progress and cancel signal, null for none
     * @throws IOException carrying the reason the page shows; no output is left behind
     */
    public static void mux(String videoPath, String audioPath, String outputPath,
                           TurkifyPlugin.ProgressReporter reporter) throws IOException {
        File videoFile = new File(videoPath);
        File audioFile = new File(audioPath);
        File outputFile = new File(outputPath);

        if (!videoFile.isFile() || !audioFile.isFile()) {
            throw new IOException("Kaynak dosya yok (görüntü=" + videoFile.exists() + ", ses=" + audioFile.exists() + ")");
        }

        MediaExtractor videoExtractor = new MediaExtractor();
        MediaExtractor audioExtractor = new MediaExtractor();
        MediaMuxer muxer = null;

        try {
            videoExtractor.setDataSource(videoFile.getAbsolutePath());
            audioExtractor.setDataSource(audioFile.getAbsolutePath());

            int videoTrackIndex = -1;
            MediaFormat videoFormat = null;
            int numVideoTracks = videoExtractor.getTrackCount();
            for (int i = 0; i < numVideoTracks; i++) {
                MediaFormat format = videoExtractor.getTrackFormat(i);
                String mime = format.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("video/")) {
                    videoTrackIndex = i;
                    videoFormat = format;
                    break;
                }
            }

            int audioTrackIndex = -1;
            MediaFormat audioFormat = null;
            int numAudioTracks = audioExtractor.getTrackCount();
            for (int i = 0; i < numAudioTracks; i++) {
                MediaFormat format = audioExtractor.getTrackFormat(i);
                String mime = format.getString(MediaFormat.KEY_MIME);
                if (mime != null && mime.startsWith("audio/")) {
                    audioTrackIndex = i;
                    audioFormat = format;
                    break;
                }
            }

            if (videoTrackIndex < 0 || audioTrackIndex < 0) {
                throw new IOException("İz bulunamadı (görüntü=" + videoTrackIndex + ", ses=" + audioTrackIndex + ")");
            }

            videoExtractor.selectTrack(videoTrackIndex);
            audioExtractor.selectTrack(audioTrackIndex);

            if (outputFile.exists()) {
                outputFile.delete();
            }

            muxer = new MediaMuxer(outputFile.getAbsolutePath(), MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4);
            int muxerVideoTrack = muxer.addTrack(videoFormat);
            int muxerAudioTrack = muxer.addTrack(audioFormat);

            if (videoFormat.containsKey(MediaFormat.KEY_ROTATION)) {
                try {
                    muxer.setOrientationHint(videoFormat.getInteger(MediaFormat.KEY_ROTATION));
                } catch (Exception ignored) {}
            }

            muxer.start();

            int videoMax = videoFormat.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE) ? videoFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) : 0;
            int audioMax = audioFormat.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE) ? audioFormat.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) : 0;
            int bufferCapacity = Math.max(DEFAULT_BUFFER_CAPACITY, Math.max(videoMax, audioMax));

            ByteBuffer buffer = ByteBuffer.allocateDirect(bufferCapacity);
            MediaCodec.BufferInfo bufferInfo = new MediaCodec.BufferInfo();

            long videoTime = videoExtractor.getSampleTime();
            long audioTime = audioExtractor.getSampleTime();
            long lastAudioPts = -1;
            int videoSampleCount = 0;
            int audioSampleCount = 0;
            long durationUs = videoFormat.containsKey(MediaFormat.KEY_DURATION) ? videoFormat.getLong(MediaFormat.KEY_DURATION) : 0;

            // Interleave video and audio samples chronologically to prevent MediaMuxer buffer overflow.
            while (videoTime >= 0 || audioTime >= 0) {
                if (reporter != null && (videoSampleCount + audioSampleCount) % PROGRESS_EVERY_SAMPLES == 0) {
                    if (reporter.isCancelled()) throw new IOException("İndirme iptal edildi.");
                    if (durationUs > 0) {
                        long reached = Math.min(durationUs, Math.max(0, Math.max(videoTime, audioTime)));
                        reporter.onProgress(PROGRESS_START + (int) (reached * (PROGRESS_END - PROGRESS_START) / durationUs));
                    }
                }
                if (audioTime < 0 || (videoTime >= 0 && videoTime <= audioTime)) {
                    bufferInfo.offset = 0;
                    bufferInfo.size = videoExtractor.readSampleData(buffer, 0);
                    if (bufferInfo.size < 0) {
                        videoTime = -1;
                        continue;
                    }
                    if (bufferInfo.size == 0) {
                        videoExtractor.advance();
                        videoTime = videoExtractor.getSampleTime();
                        continue;
                    }
                    // Samples come in decode order, so a B-frame's time really
                    // does go backwards; MPEG4Writer derives the decode times.
                    bufferInfo.presentationTimeUs = videoTime;

                    int extractorFlags = videoExtractor.getSampleFlags();
                    bufferInfo.flags = ((extractorFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;

                    buffer.position(0);
                    buffer.limit(bufferInfo.size);
                    muxer.writeSampleData(muxerVideoTrack, buffer, bufferInfo);
                    videoSampleCount++;
                    videoExtractor.advance();
                    videoTime = videoExtractor.getSampleTime();
                } else {
                    bufferInfo.offset = 0;
                    bufferInfo.size = audioExtractor.readSampleData(buffer, 0);
                    if (bufferInfo.size < 0) {
                        audioTime = -1;
                        continue;
                    }
                    if (bufferInfo.size == 0) {
                        audioExtractor.advance();
                        audioTime = audioExtractor.getSampleTime();
                        continue;
                    }
                    // MPEG4Writer refuses an audio track that goes back in time.
                    if (audioTime <= lastAudioPts) {
                        audioTime = lastAudioPts + 1000; // +1ms minimum increment
                    }
                    lastAudioPts = audioTime;
                    bufferInfo.presentationTimeUs = audioTime;

                    int extractorFlags = audioExtractor.getSampleFlags();
                    bufferInfo.flags = ((extractorFlags & MediaExtractor.SAMPLE_FLAG_SYNC) != 0) ? MediaCodec.BUFFER_FLAG_KEY_FRAME : 0;

                    buffer.position(0);
                    buffer.limit(bufferInfo.size);
                    muxer.writeSampleData(muxerAudioTrack, buffer, bufferInfo);
                    audioSampleCount++;
                    audioExtractor.advance();
                    audioTime = audioExtractor.getSampleTime();
                }
            }

            if (videoSampleCount == 0 || audioSampleCount == 0) {
                throw new IOException("Örnek yazılamadı (görüntü=" + videoSampleCount + ", ses=" + audioSampleCount + ")");
            }

            muxer.stop();
            Log.i(TAG, "Muxed successfully: " + outputPath + " (bytes: " + outputFile.length() + ", videoSamples=" + videoSampleCount + ", audioSamples=" + audioSampleCount + ")");
        } catch (IOException | RuntimeException error) {
            Log.e(TAG, "Muxing error: " + error.getMessage(), error);
            outputFile.delete();
            throw error instanceof IOException ? (IOException) error : new IOException(error.toString(), error);
        } finally {
            try {
                videoExtractor.release();
            } catch (Exception ignored) {}
            try {
                audioExtractor.release();
            } catch (Exception ignored) {}
            if (muxer != null) {
                try {
                    muxer.release();
                } catch (Exception ignored) {}
            }
        }
    }
}
