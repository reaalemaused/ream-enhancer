#!/usr/bin/env bash
# Mixes build/video.mp4 + build/music.wav + build/sfx.wav + the voiceover into ream_enhancer_promo.mp4.
#
# The voiceover (assets/vo_siri.mp3, 20.1 s) is cut at its pauses and each phrase is placed on its scene:
#   cut (s in the VO)   starts at (s in the video)   phrase
#   0.00 - 3.87          0.60    Ever wanted smooth video, but you're stuck on thirty FPS?
#   3.87 - 7.12          5.20    Choppy. Stuttering. It just doesn't feel right.
#   7.12 - 9.00          9.00    Well, I got a solution for you.
#   9.00 - 10.15        12.00    Ream Enhancer.
#  10.15 - 13.28        14.00    Drop in your clip, and it builds new frames in between.
#  13.28 - 16.30        19.60    Sixty FPS, free, in your browser.
#  16.30 - 18.71        23.00    Or a hundred and twenty with Premium.
#  18.71 - end          26.60    Ream Enhancer.
set -euo pipefail
cd "$(dirname "$0")"
OUT=${1:-ream_enhancer_promo.mp4}
VO=${VO:-assets/vo_siri.mp3}
CUTS=(0 3.87 7.12 9.00 10.15 13.28 16.30 18.71 99)
STARTS=(0.60 5.20 9.00 12.00 14.00 19.60 23.00 26.60)

n=${#STARTS[@]}
f="[3:a]aresample=48000,aformat=channel_layouts=stereo,highpass=f=80,
    acompressor=threshold=0.1:ratio=3:attack=5:release=120:makeup=1.5,
    equalizer=f=3200:t=q:w=1:g=2,equalizer=f=200:t=q:w=1:g=-2,asplit=$n"
for i in $(seq 0 $((n - 1))); do f+="[v$i]"; done
f+=";"
for i in $(seq 0 $((n - 1))); do
  a=${CUTS[$i]}; b=${CUTS[$((i + 1))]}; ms=$(awk "BEGIN{printf \"%d\", ${STARTS[$i]}*1000}")
  f+="[v$i]atrim=$a:$b,asetpts=PTS-STARTPTS,afade=t=in:d=0.01,areverse,afade=t=in:d=0.03,areverse,adelay=$ms|$ms[s$i];"
done
for i in $(seq 0 $((n - 1))); do f+="[s$i]"; done
f+="amix=inputs=$n:normalize=0,apad,atrim=0:30,asplit=3[vo][vsc1][vsc2];
  [1:a][vsc1]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=350[mus];
  [2:a][vsc2]sidechaincompress=threshold=0.05:ratio=2:attack=10:release=200[fx];
  [vo]volume=1.0[vf];[mus]volume=0.9[mf];[fx]volume=0.85[xf];
  [vf][mf][xf]amix=inputs=3:normalize=0,loudnorm=I=-14:TP=-1:LRA=11,aresample=48000[a]"

ffmpeg -v error -y -i build/video.mp4 -i build/music.wav -i build/sfx.wav -i "$VO" -filter_complex "$f" \
  -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 256k -shortest -movflags +faststart "$OUT"
echo "mixed -> $OUT"
