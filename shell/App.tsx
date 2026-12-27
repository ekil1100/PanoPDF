import { host, mount, signal, Text, View, windowSize } from 'nsh';
import { Input } from 'nsh/base';

type Recent = { id: string; name: string; page: number };
type Snapshot = {
  phase: string;
  recent: Recent[];
  page: number;
  pages: number;
  percent: number;
  vertical: boolean;
  panel: string;
  tools: boolean;
  shortcut: string;
  dragging: boolean;
};
const state = signal<Snapshot>({
  phase: 'empty',
  recent: [],
  page: 1,
  pages: 1,
  percent: 100,
  vertical: false,
  panel: '',
  tools: false,
  shortcut: 'Ctrl O',
  dragging: false,
});
const send = (action: string, id = '') => host.post('reader.action', { action, id });
host.on('reader.state', (value) => state.set(value as Snapshot));

const hints: Record<string, string> = {
  prev: '上一页',
  next: '下一页',
  in: '放大',
  out: '缩小',
  fit: '适应高度',
  layout: '切换横向和纵向布局',
  close: '关闭文档',
  tools: '高级阅读工具',
};
function Action(props: { label: string; action: string; selected?: boolean }) {
  return (
    <View
      class={
        props.selected
          ? 'rounded-lg bg-teal-700 px-3 py-2'
          : 'rounded-lg px-3 py-2 hover:bg-slate-700'
      }
      role="button"
      accessibilityLabel={hints[props.action] ?? props.label}
      tooltip={hints[props.action]}
      onPress={() => send(props.action)}
    >
      <Text class="text-sm font-medium text-white">{props.label}</Text>
    </View>
  );
}
function RecentRow(props: { index: number }) {
  const file = () => state().recent[props.index];
  return (
    <View>
      {file() ? (
        <View
          class="flex-row items-center gap-3 py-3 px-3 rounded-lg hover:bg-white"
          role="button"
          accessibilityLabel={file().name}
          onPress={() => send('recent', file().id)}
        >
          <Text class="text-xs text-teal-700 font-semibold">PDF</Text>
          <Text style={{ numberOfLines: 1 }} class="flex-1 text-sm text-slate-800">
            {file().name}
          </Text>
          <Text class="text-xs text-slate-500">第 {file().page} 页</Text>
        </View>
      ) : null}
    </View>
  );
}
function Home() {
  return (
    <View
      class={
        state().dragging
          ? 'flex-1 items-center justify-center bg-teal-100'
          : 'flex-1 items-center justify-center bg-slate-100'
      }
    >
      <View class="flex-row items-center gap-10 px-6">
        <View class="items-center gap-5">
          <View class="flex-row items-end gap-1.5">
            <View class="w-7 h-14 rounded-md bg-teal-300" />
            <View class="w-9 h-20 rounded-md bg-teal-600" />
            <View class="w-7 h-16 rounded-md bg-slate-800" />
          </View>
          <Text class="text-3xl font-bold text-slate-900">PanoPDF</Text>
          <View
            class="flex-row items-center gap-5 bg-teal-700 hover:bg-teal-800 rounded-xl px-5 py-3"
            role="button"
            accessibilityLabel="打开本地 PDF"
            onPress={() => send('open')}
          >
            <Text class="text-white font-semibold">打开本地 PDF</Text>
            <Text class="text-teal-100 text-xs">{state().shortcut}</Text>
          </View>
          <Text class="text-sm text-slate-500">
            {state().dragging ? '松开以打开' : '或将 PDF 拖到窗口中'}
          </Text>
        </View>
        {state().recent.length ? (
          <View style={{ width: Math.min(400, windowSize().width - 310) }} class="gap-1">
            <Text class="text-xs text-slate-500 font-semibold px-3 mb-2">最近阅读</Text>
            <RecentRow index={0} />
            <RecentRow index={1} />
            <RecentRow index={2} />
            <RecentRow index={3} />
            <RecentRow index={4} />
          </View>
        ) : null}
      </View>
    </View>
  );
}
function PageJump() {
  const draft = signal<string | null>(null);
  return (
    <Input
      class="w-14 h-8 rounded-md text-center text-sm bg-slate-700 text-white"
      accessibilityLabel="跳转页码"
      keyboardType="number-pad"
      value={draft() ?? String(state().page)}
      onChange={(event) => draft.set(event.value)}
      onSubmit={(event) => {
        send('page', event.text);
        draft.set(null);
      }}
      onBlur={() => draft.set(null)}
    />
  );
}
function Dock() {
  return (
    <View class="flex-1 bg-slate-900 justify-center px-2">
      <View class="flex-row items-center justify-between">
        <View class="flex-row items-center">
          <Action label="打开" action="open" />
          <Action label="目录" action="outline" selected={state().panel === 'outline'} />
          <Action label="搜索" action="search" selected={state().panel === 'search'} />
        </View>
        <View class="flex-row items-center">
          <Action label="‹" action="prev" />
          <PageJump />
          <Text class="ml-2 text-sm text-teal-200">/ {state().pages}</Text>
          <Action label="›" action="next" />
        </View>
        <View class="flex-row items-center">
          {windowSize().width > 780 ? (
            <Action label={state().vertical ? '纵向' : '横向'} action="layout" />
          ) : null}
          <Action label="−" action="out" />
          <Action label={`${state().percent}%`} action="fit" />
          <Action label="＋" action="in" />
          <Action label="工具" action="tools" selected={state().tools} />
          <Action label="关闭" action="close" />
        </View>
      </View>
    </View>
  );
}
function App() {
  return <View class="flex-1">{state().phase === 'empty' ? <Home /> : <Dock />}</View>;
}
mount(App);
