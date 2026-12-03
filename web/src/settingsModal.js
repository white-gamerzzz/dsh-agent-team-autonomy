import React from 'react';
import { Modal, Switch } from '@heroui/react';
import { NumberField } from '@heroui/react/number-field';
import { RadioGroup } from '@heroui/react/radio-group';
import { Radio } from '@heroui/react/radio';
import { useHostModal } from './hostModal.js';
import hostModalCss from '../host-modal.css?inline';
import { loadSettings, saveSettings, onSettingsChange } from './settings.js';

const h = React.createElement;

// 与 App.jsx 的 HostModalBackdrop 同构，但直接引 CSS、不回 App.jsx，避免循环 import。
// Container 必须是 Backdrop 的子节点：写成兄弟会走 RAC 的 standalone overlay 分支，进不了宿主 root。
function Backdrop(props) {
  const modal = useHostModal(hostModalCss);
  if (modal === null) return null;
  const blocked = modal.root && !modal.isTop;
  return h(Modal.Backdrop, { ...props, UNSTABLE_portalContainer: modal.root,
    isDismissable: blocked ? false : props.isDismissable,
    isKeyboardDismissDisabled: blocked || props.isKeyboardDismissDisabled });
}

function Toggle({ label, hint, checked, onChange }) {
  return h('div', { className: 'gh-setting' },
    h('div', null,
      h('b', null, label),
      hint ? h('span', null, hint) : null),
    h(Switch, { 'aria-label': label, isSelected: checked, onChange },
      h(Switch.Content, null, h(Switch.Control, null, h(Switch.Thumb)))));
}

function Choice({ name, value, onChange, options }) {
  return h(RadioGroup, { 'aria-label': name, value, onChange: (v) => onChange(v) },
    h('div', { className: 'settings-radios' },
      options.map((o) => h(Radio, { key: o.value, value: o.value },
        h(Radio.Content, null,
          h(Radio.Control, null, h(Radio.Indicator, null)),
          o.label)))));
}

// 输入中间态（清空 / 越界）只留在本地 draft，合法值才回写存储；
// 非法中间态不落库，显示值由 react-stately commit 钳制，normalize 兜底
function Num({ label, hint, value, min, max, onChange }) {
  const [draft, setDraft] = React.useState(value);
  React.useEffect(() => { setDraft(value); }, [value]);
  const legal = (v) => Number.isFinite(v) && v >= min && v <= max;
  return h('div', { className: 'gh-setting' },
    h('div', null,
      h('b', null, label),
      hint ? h('span', null, hint) : null),
    h(NumberField, { 'aria-label': label, value: Number.isFinite(draft) ? draft : NaN, minValue: min, maxValue: max, step: 1,
      onChange: (v) => { setDraft(v); if (legal(v)) onChange(Math.round(v)); } },
      h(NumberField.Group, null,
        h(NumberField.DecrementButton, null, '−'),
        h(NumberField.Input, null),
        h(NumberField.IncrementButton, null, '+'))));
}

export function SettingsModal({ onClose }) {
  const [cfg, setCfg] = React.useState(() => loadSettings());
  React.useEffect(() => onSettingsChange(setCfg), []);
  const patch = (fn) => setCfg(saveSettings(fn(cfg)));

  return h(Modal.Root, { isOpen: true, onOpenChange: (open) => { if (!open) onClose(); } },
    h(Backdrop, { className: 'gh-modal-backdrop', isDismissable: true },
      h(Modal.Container, { className: 'gh-modal-container' },
        h(Modal.Dialog, { className: 'gh-dialog settings-dialog', 'aria-label': '设置 · 界面偏好' },
          h(Modal.Header, null,
            h(Modal.Heading, null, '设置 · 界面偏好'),
            h(Modal.CloseTrigger, { 'aria-label': '关闭设置' }, '×')),
          h(Modal.Body, { className: 'gh-dialog-body' },
            h('div', { className: 'settings-group' },
              h('h3', null, '待办悬浮窗'),
              h(Toggle, { label: '启用待办悬浮窗', hint: '在面板上常驻待办入口', checked: cfg.todoFloat.enabled,
                onChange: (v) => patch((c) => ({ todoFloat: { ...c.todoFloat, enabled: v } })) }),
              h(Toggle, { label: '随工作室启动', checked: cfg.todoFloat.autostart,
                onChange: (v) => patch((c) => ({ todoFloat: { ...c.todoFloat, autostart: v } })) })),
            h('div', { className: 'settings-group' },
              h('h3', null, '待办检查'),
              h(Choice, { name: '角标规则', value: cfg.openItems.badgeRule,
                onChange: (v) => patch((c) => ({ openItems: { ...c.openItems, badgeRule: v } })),
                options: [{ value: 'attention', label: '只数需人工项' }, { value: 'all', label: '数全部待办' }] }),
              h(Num, { label: '检查间隔（小时）', hint: '1–72 小时', value: cfg.openItems.intervalHours, min: 1, max: 72,
                onChange: (v) => patch((c) => ({ openItems: { ...c.openItems, intervalHours: v } })) }),
              h(Choice, { name: '排序方式', value: cfg.openItems.sortMode,
                onChange: (v) => patch((c) => ({ openItems: { ...c.openItems, sortMode: v } })),
                options: [{ value: 'auto', label: '自动（按风险）' }, { value: 'manual', label: '手动（保持原序）' }] })),
            h('div', { className: 'settings-group' },
              h('h3', null, '界面'),
              h(Toggle, { label: '显示 issue 关联', checked: cfg.ui.showIssueLinks,
                onChange: (v) => patch((c) => ({ ui: { ...c.ui, showIssueLinks: v } })) }))))))));
}
