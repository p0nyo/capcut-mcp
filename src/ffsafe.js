// Shared protection for every ffmpeg / ffprobe call that reads a file a user named (CC-SEC).
// ffmpeg and ffprobe choose the input format from the file's CONTENT, not its name. A text file called photo.jpg or clip.mp4
// that is really an ffconcat list, an HLS playlist or a DASH manifest would make them open other files it names (a sibling
// file, an absolute path), even with `-protocol_whitelist file`. `-format_whitelist` closes that: only ordinary image, video
// and sound formats may be opened; no concat, hls, dash, sdp, ... Always use both options together, before the input.
import path from 'path';
import { execFileSync } from 'child_process';

export const PROTOCOLS = 'file';
export const FORMATS = 'mov,mp4,matroska,webm,avi,mpegts,mpeg,flv,asf,gif,image2,png_pipe,jpeg_pipe,webp_pipe,bmp_pipe,tiff_pipe,wav,mp3,aac,flac,ogg,mpegvideo,h264,hevc,aiff,ac3,eac3,amr,caf,mxf,dv,ivf,w64,ico_pipe,jpegxl_pipe,avif_pipe,tga_pipe,pam_pipe,pgm_pipe,ppm_pipe';
// the two options, to put before `-i`
export const SAFE_INPUT = ['-protocol_whitelist', PROTOCOLS, '-format_whitelist', FORMATS];

// Throws unless ffprobe can open the file as an ordinary media file under the whitelists. A missing ffprobe throws too, unless
// `ifMissing: 'skip'` (callers that can work without ffprobe; ffmpeg is then missing as well, so nothing can follow a playlist).
export function assertPlainFormat(file, { ifMissing = 'throw' } = {}) {
  try { execFileSync('ffprobe', ['-v', 'error', ...SAFE_INPUT, '-show_entries', 'format=format_name', '-of', 'csv=p=0', `file:${file}`], { timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 16 }); }
  catch (e) {
    if (e.code === 'ENOENT') { if (ifMissing === 'skip') return; throw new Error('ffprobe is not installed, so the file cannot be checked; install ffmpeg first'); }
    throw new Error(`${path.basename(file)} is not an ordinary image or video file (playlists and unknown formats are refused); nothing was changed`);
  }
}
