import { Effect, pipe } from 'effect';
import { attempt } from './app-effects';

interface Manifest {
  id: string;
  runtime: string;
  code: string;
  wasm: string;
  capabilities: string;
  nativeExports: Record<string, string[]>;
  linked: boolean;
}
export interface Player {
  runModule(url: string, options: object): Promise<void>;
  hostEvent(name: string, payload: object): void;
  stop(): void;
}
type Runtime = { createPlayer(node: HTMLElement, options: object): Promise<Player> };
const base = new URL('./PanoPDF/', document.baseURI);
const asset = (file: string) => new URL(file, base).href;
const loadError = (cause: unknown) => ({ _tag: 'ShellLoadError' as const, cause });
const manifest = attempt(
  () => fetch(asset('player.json')).then((response) => response.json() as Promise<Manifest>),
  loadError,
);

export function startShell(
  node: HTMLElement,
  dispatch: (action: string, id: string) => void,
  fail: () => void,
) {
  // NSH 0.11 keeps window listeners and a root ResizeObserver after stop().
  // Give the player a disposable browsing context with the host's inherited CSP.
  const frame = document.createElement('iframe');
  frame.title = 'PanoPDF 阅读控制';
  frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
  node.append(frame);
  const doc = frame.contentDocument!;
  doc.documentElement.lang = 'zh-CN';
  doc.body.style.cssText = 'margin:0;height:100vh;overflow:hidden';
  const root = doc.createElement('div');
  root.style.cssText = 'position:relative;height:100%;width:100%';
  doc.body.append(root);
  const runtime = Promise.withResolvers<Runtime>();
  const script = doc.createElement('script');
  script.type = 'module';
  script.src = asset('runtime.js');
  script.onerror = () => runtime.reject(new Error('NSH runtime unavailable'));
  script.onload = () => runtime.resolve(Reflect.get(frame.contentWindow!, 'panoRuntime'));
  doc.head.append(script);
  doc.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    const forwarded = new KeyboardEvent('keydown', event);
    if (!document.dispatchEvent(forwarded)) event.preventDefault();
  });
  for (const type of ['dragenter', 'dragleave', 'dragover', 'drop'] as const) {
    doc.addEventListener(type, (event) => {
      if (
        !document.dispatchEvent(
          new DragEvent(type, { dataTransfer: event.dataTransfer, cancelable: true }),
        )
      )
        event.preventDefault();
    });
  }
  let player: Player | undefined;
  let stopped = false;
  const call = (name: string, value: unknown) => {
    if (stopped || name !== 'reader.action' || !value || typeof value !== 'object') return;
    if (
      'action' in value &&
      typeof value.action === 'string' &&
      'id' in value &&
      typeof value.id === 'string'
    )
      dispatch(value.action, value.id);
  };
  const load = ([app, module]: [Manifest, Runtime]) =>
    pipe(
      Effect.succeed(module),
      Effect.flatMap((runtime) =>
        attempt(
          () =>
            runtime.createPlayer(root, {
              baseURL: base.href,
              wasm: asset(app.wasm),
              history: false,
              idiom: 'desktop',
              host: { call, post: call },
              overlay: false,
              onError: (error: unknown) => {
                if (!stopped) {
                  console.error('NSH', error);
                  fail();
                }
              },
            }),
          loadError,
        ),
      ),
      Effect.flatMap((instance) => {
        if (stopped) return Effect.sync(() => instance.stop());
        player = instance;
        return attempt(
          () => instance.runModule(asset(app.code), { ...app, appId: app.id }),
          loadError,
        );
      }),
    );
  const boot = pipe(
    Effect.all([manifest, attempt(() => runtime.promise, loadError)], { concurrency: 2 }),
    Effect.flatMap(load),
    Effect.match({
      onFailure: (error) => {
        if (!stopped) {
          console.error(error);
          fail();
        }
      },
      onSuccess: () => (stopped ? undefined : player),
    }),
  );
  return {
    ready: Effect.runPromise(boot),
    stop: () => {
      stopped = true;
      player?.stop();
      runtime.reject(new Error('Shell disposed'));
      frame.remove();
    },
  };
}
