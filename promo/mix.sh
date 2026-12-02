#!/usr/bin/env bash
# Mixes build/video.mp4 + build/music.wav + build/sfx.wav (+ assets/vo.mp3 if present)
# into ream_enhancer_promo.mp4.
#
# The voiceover is cut at two pauses so each "Ream Enhancer" lands on its logo hit:
#   0.00-10.35 s  -> starts at 0.80 s
#   10.35-24.25 s -> starts at 11.75 s
#   24.25-end     -> starts at 26.05 s
set -euo pipefail
cd "$(dirname "$0")"
OUT=${1:-ream_enhancer_promo.mp4}

if [[ -f assets/vo.mp3 ]]; then
  ffmpeg -v error -y -i build/video.mp4 -i build/music.wav -i build/sfx.wav -i assets/vo.mp3 -filter_complex "
    [3:a]aresample=48000,aformat=channel_layouts=stereo,highpass=f=70,
         acompressor=threshold=0.1:ratio=3:attack=5:release=120:makeup=1.6,
         equalizer=f=3500:t=q:w=1:g=2,asplit=3[v0][v1][v2];
    [v0]atrim=0:10.35,asetpts=PTS-STARTPTS,afade=t=out:st=10.25:d=0.1,adelay=800|800[s0];
    [v1]atrim=10.35:24.25,asetpts=PTS-STARTPTS,adelay=11750|11750[s1];
    [v2]atrim=24.25,asetpts=PTS-STARTPTS,adelay=26050|26050[s2];
    [s0][s1][s2]amix=inputs=3:normalize=0,apad,atrim=0:30,asplit=3[vo][vsc1][vsc2];
    [1:a][vsc1]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=350:makeup=1[mus];
    [2:a][vsc2]sidechaincompress=threshold=0.05:ratio=2:attack=10:release=200[fx];
    [vo]volume=1.0[vf];[mus]volume=0.9[mf];[fx]volume=0.85[xf];
    [vf][mf][xf]amix=inputs=3:normalize=0,loudnorm=I=-14:TP=-1:LRA=11,aresample=48000[a]" \
    -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 256k -shortest -movflags +faststart "$OUT"
  echo "mixed with voiceover -> $OUT"
else
  ffmpeg -v error -y -i build/video.mp4 -i build/music.wav -i build/sfx.wav -filter_complex "
    [1:a][2:a]amix=inputs=2:normalize=0,loudnorm=I=-16:TP=-1:LRA=11,aresample=48000[a]" \
    -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 256k -shortest -movflags +faststart "$OUT"
  echo "no assets/vo.mp3 yet: mixed music + sound effects only -> $OUT"
fi
