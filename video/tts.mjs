// One OpenAI TTS clip per line of lines.json -> vo/n<i>.wav, plus vo/durations.json (needs OPENAI_API_KEY).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const key = process.env.OPENAI_API_KEY; if (!key) throw new Error('Set OPENAI_API_KEY');
const lines = JSON.parse(fs.readFileSync('lines.json', 'utf8'));
const only = process.argv.slice(2).map(Number);
fs.mkdirSync('vo', { recursive: true });
await Promise.all(lines.map(async ([, input], i) => {
  if (only.length && !only.includes(i)) return;
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'cedar', input, response_format: 'wav',
      instructions: 'Warm, natural speaker explaining a project they built to a friend. Conversational, relaxed but brisk pace, clear diction, real human intonation and small pauses. Never robotic, never salesy, never like an advert.' }),
  });
  if (!r.ok) throw new Error(`line ${i}: ${r.status} ${await r.text()}`);
  fs.writeFileSync(`vo/raw${i}.wav`, Buffer.from(await r.arrayBuffer()));
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', `vo/raw${i}.wav`, '-af', 'silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse', '-ar', '48000', '-ac', '1', `vo/n${i}.wav`]);
  fs.rmSync(`vo/raw${i}.wav`);
  console.log('ok', i);
}));
const d = lines.map((_, i) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', `vo/n${i}.wav`]).toString()));
fs.writeFileSync('vo/durations.json', JSON.stringify(d));
console.log(d.map((x) => x.toFixed(1)).join(' '), 'total', d.reduce((a, b) => a + b, 0).toFixed(1));
