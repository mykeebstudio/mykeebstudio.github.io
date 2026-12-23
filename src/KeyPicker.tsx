import { useMemo, useState, type CSSProperties } from 'react';
import type { BehaviorBinding } from '@zmkfirmware/zmk-studio-ts-client/keymap';
import type { BehaviorOption } from './useStudioCore';
import BehaviorParamEditor from './BehaviorParamEditor';
import { ModifierToggles, encodeHidUsage, modifierNames, modifiersFromParam } from './hidModifiers';

export type PickerLayout = 'US' | 'JP';
type BindingCategory = 'keyboard' | 'hold-tap' | 'mouse' | 'media' | 'layers' | 'bluetooth' | 'other';

export type KeyChoice = {
  label: string;
  page: number;
  usage: number;
  units?: number;
  secondary?: string;
};

const LAYOUT_STORAGE_KEY = 'my-zmk-studio-key-picker-layout';

const CATEGORIES: Array<{ id: BindingCategory; label: string }> = [
  { id: 'keyboard', label: 'Keyboard' },
  { id: 'hold-tap', label: 'Hold / Tap' },
  { id: 'mouse', label: 'Mouse' },
  { id: 'media', label: 'Media' },
  { id: 'layers', label: 'Layers' },
  { id: 'bluetooth', label: 'Bluetooth' },
  { id: 'other', label: 'Other' },
];

const key = (label: string, usage: number, units = 1, secondary?: string): KeyChoice => ({ label, page: 0x07, usage, units, secondary });

const letters: Record<string, number> = Object.fromEntries(
  Array.from({ length: 26 }, (_, index) => [String.fromCharCode(65 + index), 4 + index]),
);

const NAV_ROWS: KeyChoice[][] = [
  [key('PrtSc', 70), key('ScrLk', 71), key('Pause', 72), key('Ins', 73), key('Home', 74), key('PgUp', 75)],
  [key('Del', 76), key('End', 77), key('PgDn', 78), key('←', 80), key('↓', 81), key('↑', 82), key('→', 79), key('Menu', 101)],
];

const US_ROWS: KeyChoice[][] = [
  [key('Esc', 41, 1.25), ...Array.from({ length: 12 }, (_, index) => key(`F${index + 1}`, 58 + index))],
  [
    key('`', 53, 1, '~'), key('1', 30, 1, '!'), key('2', 31, 1, '@'), key('3', 32, 1, '#'),
    key('4', 33, 1, '$'), key('5', 34, 1, '%'), key('6', 35, 1, '^'), key('7', 36, 1, '&'),
    key('8', 37, 1, '*'), key('9', 38, 1, '('), key('0', 39, 1, ')'), key('-', 45, 1, '_'),
    key('=', 46, 1, '+'), key('Backspace', 42, 2),
  ],
  [key('Tab', 43, 1.5), ...'QWERTYUIOP'.split('').map((label) => key(label, letters[label])), key('[', 47, 1, '{'), key(']', 48, 1, '}'), key('\\', 49, 1.5, '|')],
  [key('Caps', 57, 1.8), ...'ASDFGHJKL'.split('').map((label) => key(label, letters[label])), key(';', 51, 1, ':'), key("'", 52, 1, '"'), key('Enter', 40, 2.2)],
  [key('LShift', 225, 2.25), ...'ZXCVBNM'.split('').map((label) => key(label, letters[label])), key(',', 54, 1, '<'), key('.', 55, 1, '>'), key('/', 56, 1, '?'), key('RShift', 229, 2.75)],
  [key('LCtrl', 224, 1.4), key('LGUI', 227, 1.4), key('LAlt', 226, 1.4), key('Space', 44, 6.2), key('RAlt', 230, 1.4), key('RGUI', 231, 1.4), key('RCtrl', 228, 1.4)],
  ...NAV_ROWS,
];

const JP_ROWS: KeyChoice[][] = [
  [key('Esc', 41, 1.25), ...Array.from({ length: 12 }, (_, index) => key(`F${index + 1}`, 58 + index))],
  [
    key('半角/全角', 53, 1.35), key('1', 30, 1, '!'), key('2', 31, 1, '"'), key('3', 32, 1, '#'),
    key('4', 33, 1, '$'), key('5', 34, 1, '%'), key('6', 35, 1, '&'), key('7', 36, 1, "'"),
    key('8', 37, 1, '('), key('9', 38, 1, ')'), key('0', 39), key('-', 45, 1, '='),
    key('^', 46, 1, '~'), key('¥', 137, 1, '|'), key('Backspace', 42, 1.8),
  ],
  [key('Tab', 43, 1.5), ...'QWERTYUIOP'.split('').map((label) => key(label, letters[label])), key('@', 47, 1, '`'), key('[', 48, 1, '{'), key('Enter', 40, 2)],
  [key('Caps', 57, 1.8), ...'ASDFGHJKL'.split('').map((label) => key(label, letters[label])), key(';', 51, 1, '+'), key(':', 52, 1, '*'), key(']', 50, 1, '}')],
  [key('LShift', 225, 2.1), ...'ZXCVBNM'.split('').map((label) => key(label, letters[label])), key(',', 54, 1, '<'), key('.', 55, 1, '>'), key('/', 56, 1, '?'), key('\\', 135, 1, '_'), key('RShift', 229, 2.1)],
  [key('LCtrl', 224, 1.3), key('LGUI', 227, 1.3), key('LAlt', 226, 1.3), key('無変換', 139, 1.45), key('Space', 44, 3.5), key('変換', 138, 1.45), key('かな', 136, 1.45), key('RAlt', 230, 1.3), key('RCtrl', 228, 1.3)],
  ...NAV_ROWS,
];

const MEDIA: KeyChoice[] = [
  { label: 'Play/Pause', page: 0x0c, usage: 0xcd, units: 1.5 },
  { label: 'Previous', page: 0x0c, usage: 0xb6, units: 1.4 },
  { label: 'Next', page: 0x0c, usage: 0xb5, units: 1.2 },
  { label: 'Mute', page: 0x0c, usage: 0xe2, units: 1.1 },
  { label: 'Volume -', page: 0x0c, usage: 0xea, units: 1.3 },
  { label: 'Volume +', page: 0x0c, usage: 0xe9, units: 1.3 },
];

function encodedUsage(choice: KeyChoice, modifiers = 0) {
  // Modifiers only apply to keyboard-page usages; consumer usages must stay
  // unmodified (firmware rejects modified consumer keycodes).
  return encodeHidUsage(choice.page, choice.usage, choice.page === 0x07 ? modifiers : 0);
}

function findKeyPressBehavior(options: BehaviorOption[] | null) {
  if (!options) return undefined;
  return options.find((option) => /key\s*press|keypress/i.test(option.displayName));
}

function behaviorCategory(option: BehaviorOption): BindingCategory {
  const name = option.displayName.toLowerCase();
  if (/hold.?tap|mod.?tap|layer.?tap/.test(name)) return 'hold-tap';
  if (/mouse|pointer|scroll|wheel|move/.test(name)) return 'mouse';
  if (/bluetooth|\bbt\b/.test(name)) return 'bluetooth';
  if (/layer|momentary|toggle.*layer|to layer/.test(name)) return 'layers';
  if (/media|consumer|volume|play|mute|next|previous/.test(name)) return 'media';
  if (/key\s*press|keypress/.test(name)) return 'keyboard';
  return 'other';
}

function categoryForBinding(binding: BehaviorBinding, options: BehaviorOption[] | null): BindingCategory {
  const option = options?.find((item) => item.id === binding.behaviorId);
  return option ? behaviorCategory(option) : 'keyboard';
}

export function loadKeyPickerLayout(): PickerLayout {
  try { return window.localStorage.getItem(LAYOUT_STORAGE_KEY) === 'JP' ? 'JP' : 'US'; }
  catch { return 'US'; }
}

function KeyboardKey({ choice, onChoose, disabled }: { choice: KeyChoice; onChoose: (choice: KeyChoice) => void; disabled: boolean }) {
  return (
    <button
      type="button"
      className="key-picker-key keyboard-layout-key"
      style={{ '--key-units': choice.units ?? 1 } as CSSProperties}
      disabled={disabled}
      onClick={() => onChoose(choice)}
      title={`HID ${choice.page.toString(16)}:${choice.usage.toString(16)}`}
    >
      {choice.secondary && <small>{choice.secondary}</small>}
      <strong>{choice.label}</strong>
    </button>
  );
}


export function StandardKeyboardPicker({
  layout,
  onChoose,
  disabled,
}: {
  layout: PickerLayout;
  onChoose: (choice: KeyChoice) => void;
  disabled: boolean;
}) {
  const rows: KeyChoice[][] = layout === 'JP' ? JP_ROWS : US_ROWS;
  return (
    <div className={`standard-keyboard-picker layout-${layout.toLowerCase()}`}>
      {rows.map((row, rowIndex) => (
        <div className="standard-keyboard-row" key={`${layout}:${rowIndex}`}>
          {row.map((choice, choiceIndex) => (
            <KeyboardKey
              key={`${choice.page}:${choice.usage}:${choiceIndex}`}
              choice={choice}
              onChoose={onChoose}
              disabled={disabled}
            />
          ))}
        </div>
      ))}
    </div>
  );
}

function BehaviorCards({
  options,
  selectedId,
  onSelect,
}: {
  options: BehaviorOption[];
  selectedId: number;
  onSelect: (option: BehaviorOption) => void;
}) {
  if (!options.length) return <div className="binding-category-empty">No behaviors in this category.</div>;
  return (
    <div className="binding-behavior-grid">
      {options.map((option) => (
        <button
          type="button"
          key={option.id}
          className={`binding-behavior-card ${selectedId === option.id ? 'active' : ''}`}
          onClick={() => onSelect(option)}
        >
          <strong>{option.displayName}</strong>
          <small>Behavior #{option.id}</small>
        </button>
      ))}
    </div>
  );
}

export default function KeyPicker({
  position,
  currentBinding,
  behaviorOptions,
  busy,
  onChooseBinding,
  onCancel,
  contextLabel,
  title = 'Choose output',
  description,
  layerNames = [],
}: {
  position?: number;
  currentBinding: BehaviorBinding;
  behaviorOptions: BehaviorOption[] | null;
  busy: boolean;
  onChooseBinding: (binding: BehaviorBinding) => void;
  onCancel: () => void;
  contextLabel?: string;
  title?: string;
  description?: string;
  layerNames?: string[];
}) {
  const [layout, setLayout] = useState<PickerLayout>(loadKeyPickerLayout);
  const [binding, setBinding] = useState<BehaviorBinding>({ ...currentBinding });
  // Restore any modifiers already on the binding being edited so they stay
  // visible in the picker and are not silently dropped when a key is chosen.
  const [modifiers, setModifiers] = useState<number>(() => modifiersFromParam(currentBinding.param1));
  const [holdTapParam, setHoldTapParam] = useState<1 | 2>(1);
  const [category, setCategory] = useState<BindingCategory>(() => categoryForBinding(currentBinding, behaviorOptions));
  const keyPressBehavior = useMemo(() => findKeyPressBehavior(behaviorOptions), [behaviorOptions]);
  const selectedBehavior = useMemo(
    () => behaviorOptions?.find((option) => option.id === binding.behaviorId),
    [behaviorOptions, binding.behaviorId],
  );
  const grouped = useMemo(() => {
    const result: Record<BindingCategory, BehaviorOption[]> = {
      keyboard: [], 'hold-tap': [], mouse: [], media: [], layers: [], bluetooth: [], other: [],
    };
    for (const option of behaviorOptions ?? []) result[behaviorCategory(option)].push(option);
    return result;
  }, [behaviorOptions]);
  const rows = layout === 'JP' ? JP_ROWS : US_ROWS;
  const label = contextLabel ?? (position === undefined ? 'Choose binding' : `Editing position ${position}`);

  function chooseKey(choice: KeyChoice) {
    if (!keyPressBehavior) return;
    onChooseBinding({ behaviorId: keyPressBehavior.id, param1: encodedUsage(choice, modifiers), param2: 0 });
  }

  function changeLayout(next: PickerLayout) {
    setLayout(next);
    try { window.localStorage.setItem(LAYOUT_STORAGE_KEY, next); } catch { /* keep in memory */ }
  }

  function selectBehavior(option: BehaviorOption) {
    setBinding({ behaviorId: option.id, param1: 0, param2: 0 });
  }

  const showBehaviorEditor = category !== 'keyboard' && selectedBehavior && behaviorCategory(selectedBehavior) === category;
  const isHoldTap = selectedBehavior ? behaviorCategory(selectedBehavior) === 'hold-tap' : false;
  const holdTapDescription = isHoldTap
    ? (/layer.?tap/i.test(selectedBehavior?.displayName ?? '')
      ? 'Choose the layer activated while held, then the key sent when tapped.'
      : 'Choose the key held and the key sent when tapped.')
    : undefined;

  return (
    <section className="panel key-picker-panel binding-picker-panel">
      <div className="key-picker-heading">
        <div>
          <span>{label}</span>
          <h3>{title}</h3>
          <p>{description ?? 'Choose a category, then select the output or behavior.'}</p>
        </div>
        <div className="key-picker-heading-actions">
          {category === 'keyboard' && (
            <div className="key-layout-toggle" role="group" aria-label="Keyboard layout">
              <button type="button" className={layout === 'US' ? 'active' : ''} onClick={() => changeLayout('US')}>US</button>
              <button type="button" className={layout === 'JP' ? 'active' : ''} onClick={() => changeLayout('JP')}>JP</button>
            </div>
          )}
          <button type="button" className="button secondary" onClick={onCancel}>Cancel</button>
        </div>
      </div>

      <div className="binding-category-tabs" role="tablist" aria-label="Binding category">
        {CATEGORIES.map((item) => (
          <button
            type="button"
            role="tab"
            aria-selected={category === item.id}
            key={item.id}
            className={category === item.id ? 'active' : ''}
            onClick={() => setCategory(item.id)}
          >
            {item.label}
            {item.id !== 'keyboard' && grouped[item.id].length > 0 && <small>{grouped[item.id].length}</small>}
          </button>
        ))}
      </div>

      {category === 'keyboard' ? (
        <>
          {!keyPressBehavior && <div className="notice">Key Press behavior metadata is unavailable.</div>}
          <div className="key-picker-modifiers">
            <div className="key-picker-modifiers-head">
              <strong>Modifiers</strong>
              <span>
                {modifiers
                  ? `${modifierNames(modifiers).join(' + ')} + key`
                  : 'Applied to the key you choose'}
              </span>
              {modifiers !== 0 && (
                <button type="button" className="key-picker-modifiers-clear" onClick={() => setModifiers(0)}>
                  Clear
                </button>
              )}
            </div>
            <ModifierToggles value={modifiers} onChange={setModifiers} disabled={busy || !keyPressBehavior} />
          </div>
          <StandardKeyboardPicker
            layout={layout}
            onChoose={chooseKey}
            disabled={busy || !keyPressBehavior}
          />
        </>
      ) : category === 'hold-tap' ? (
        <div className="binding-behavior-section">
          <div className="binding-quick-heading"><strong>Hold / Tap behaviors</strong><span>Tap a key, hold for another action</span></div>
          <BehaviorCards options={grouped['hold-tap']} selectedId={binding.behaviorId} onSelect={selectBehavior} />
        </div>
      ) : category === 'media' ? (
        <>
          <div className="binding-quick-section">
            <div className="binding-quick-heading"><strong>Media keys</strong><span>Quick choices</span></div>
            <div className="key-picker-extra-keys">
              {MEDIA.map((choice) => <KeyboardKey key={`${choice.page}:${choice.usage}`} choice={choice} onChoose={chooseKey} disabled={busy || !keyPressBehavior} />)}
            </div>
          </div>
          <div className="binding-behavior-section">
            <div className="binding-quick-heading"><strong>Media behaviors</strong><span>Firmware behaviors</span></div>
            <BehaviorCards options={grouped.media} selectedId={binding.behaviorId} onSelect={selectBehavior} />
          </div>
        </>
      ) : (
        <div className="binding-behavior-section">
          <BehaviorCards options={grouped[category]} selectedId={binding.behaviorId} onSelect={selectBehavior} />
        </div>
      )}

      {showBehaviorEditor && (
        <div className="binding-parameter-editor">
          <div className="binding-selected-behavior">
            <div><span>Selected behavior</span><strong>{selectedBehavior.displayName}</strong><small>{holdTapDescription}</small></div>
            <code>#{selectedBehavior.id}</code>
          </div>
          {isHoldTap ? (
            <>
              <div className="hold-tap-steps" role="tablist" aria-label="Hold/Tap output">
                <button
                  type="button"
                  role="tab"
                  aria-selected={holdTapParam === 1}
                  className={holdTapParam === 1 ? 'active' : ''}
                  onClick={() => setHoldTapParam(1)}
                >
                  <span>HOLD</span>
                  <small>{/layer.?tap/i.test(selectedBehavior.displayName) ? 'Layer' : 'Key'}</small>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={holdTapParam === 2}
                  className={holdTapParam === 2 ? 'active' : ''}
                  onClick={() => setHoldTapParam(2)}
                >
                  <span>TAP</span>
                  <small>Key</small>
                </button>
              </div>
              <div className="hold-tap-editor">
                <BehaviorParamEditor
                  option={selectedBehavior}
                  param={holdTapParam}
                  label={holdTapParam === 1
                    ? (/layer.?tap/i.test(selectedBehavior.displayName) ? 'Hold layer' : 'Hold key')
                    : 'Tap key'}
                  value={holdTapParam === 1 ? binding.param1 : binding.param2}
                  onChange={(value) => setBinding({
                    ...binding,
                    ...(holdTapParam === 1 ? { param1: value } : { param2: value }),
                  })}
                  layerNames={layerNames}
                />
              </div>
            </>
          ) : (
            <div className="binding-param-grid">
              <BehaviorParamEditor
                option={selectedBehavior}
                param={1}
                value={binding.param1}
                onChange={(param1) => setBinding({ ...binding, param1 })}
                layerNames={layerNames}
              />
              <BehaviorParamEditor
                option={selectedBehavior}
                param={2}
                value={binding.param2}
                onChange={(param2) => setBinding({ ...binding, param2 })}
                layerNames={layerNames}
              />
            </div>
          )}
          <button type="button" className="button metadata-use-binding" disabled={busy} onClick={() => onChooseBinding(binding)}>
            {busy ? 'Applying…' : 'Use this binding'}
          </button>
        </div>
      )}
    </section>
  );
}
