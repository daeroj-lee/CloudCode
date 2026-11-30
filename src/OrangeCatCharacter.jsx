import orangeCat from './assets/orange-cat-sticker.png';
import orangeCatEating from './assets/orange-cat-eating.png';
import orangeCatFixing from './assets/orange-cat-fixing.png';
import orangeCatInspecting from './assets/orange-cat-inspecting.png';
import orangeCatReading from './assets/orange-cat-reading.png';
import orangeCatTyping from './assets/orange-cat-typing.png';

const poses = new Map([
  ['idle', orangeCat],
  ['eating', orangeCatEating],
  ['typing', orangeCatTyping],
  ['reading', orangeCatReading],
  ['inspecting', orangeCatInspecting],
  ['fixing', orangeCatFixing],
]);

export default function OrangeCatCharacter({ action = 'idle' }) {
  const pose = poses.has(action) ? action : 'idle';
  return <span className="cat-pose-stack" data-action={pose} role="img" aria-label="Animated Eleceed-inspired orange cat companion">
    <img key={pose} src={poses.get(pose)} className={`cat-sticker cat-${pose}-pose active`} alt="" draggable={false} />
  </span>;
}
