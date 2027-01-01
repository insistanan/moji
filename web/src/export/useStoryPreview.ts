import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { layoutChecksSchema, type ExportRecord, type LayoutChecks } from '@shared/export/protocol.ts';
import { resourcesOfBrief } from '@shared/export/resources.ts';
import type { PageSpec } from '@shared/export/page.ts';
import { api, describe } from '../api.ts';
import { checkBeforeExport, compileStory, dataUrlFromBlob, type AssetPayload } from './story/compile.ts';

export function formatBytes(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

type CheckState = {
  html: string;
  bytes: number;
  imageCount: number;
  warnings: string[];
  checks?: LayoutChecks;
};

export function useStoryPreview({
  record,
  spec,
  version,
  device,
  motion,
  onError,
}: {
  record: ExportRecord;
  spec: PageSpec;
  version: number;
  device: string;
  motion: 'full' | 'subtle';
  onError: (message: string) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [result, setCompiled] = useState<CheckState & { motion: 'full' | 'subtle' }>();
  const compiled = result?.motion === motion ? result : undefined;
  const [compileError, setCompileError] = useState('');
  const nonce = useRef('');
  const reported = useRef<string>('');
  const measureTimer = useRef<number | undefined>(undefined);
  const sources = useMemo(() => record.brief?.publicSources ?? [], [record.brief]);
  // 刷新状态时会重新解析记录对象；用内容签名避免同一版本反复重编译和重置预览。
  const specJson = JSON.stringify(spec);
  const assetsJson = JSON.stringify(record.assets[String(version)] ?? []);
  const sourcesJson = JSON.stringify(sources);
  const briefJson = JSON.stringify(
    record.brief?.points.flatMap((point) => point.materials.map((item) => [item.ref, item.text ?? ''])) ?? []
  );
  const resources = useMemo(
    () => (record.brief ? resourcesOfBrief(record.brief) : new Map()),
    // 资源只由已确认材料的原文决定；原文签名不变时复用同一份 Map。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [briefJson]
  );

  // 按当前版本重新装配资源并编译为最终字节；预览与下载使用同一份字节。
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    setCompileError('');
    setCompiled(undefined);
    (async () => {
      if (!record.brief) throw new Error('找不到当前版本的选材记录，请重新选材。');
      checkBeforeExport(spec, record.brief);
      const manifest = record.assets[String(version)] ?? [];
      const cache = new Map<string, string>();
      const payloads: AssetPayload[] = [];
      for (const asset of manifest) {
        const used = spec.assets.some((item) => item.id === asset.assetId);
        if (!used) continue;
        let dataUrl = cache.get(asset.hash);
        if (!dataUrl) {
          const response = await fetch(api.exportAsset(record.id, version, asset.assetId), {
            signal: controller.signal,
          });
          if (!response.ok) {
            const body = await response.json().catch(() => ({ error: `图片读取失败 (${response.status})` }));
            throw new Error(body.error ?? '图片读取失败。');
          }
          dataUrl = await dataUrlFromBlob(await response.blob());
          cache.set(asset.hash, dataUrl);
        }
        payloads.push({ assetId: asset.assetId, dataUrl, bytes: asset.bytes, mime: asset.mime });
      }
      const result = await compileStory({ spec, assets: payloads, sources, resources, motion });
      if (!alive) return;
      const warnings = [...result.warnings];
      if (result.bytes > 20 * 1024 * 1024)
        warnings.push(`成品体积 ${formatBytes(result.bytes)}，超过 20 MB，建议压缩或删减图片。`);
      else if (result.bytes > 10 * 1024 * 1024)
        warnings.push(`成品体积 ${formatBytes(result.bytes)}，超过 10 MB 目标。`);
      setCompiled({ motion, html: result.html, bytes: result.bytes, imageCount: result.imageCount, warnings });
    })().catch((e) => {
      if (!alive || controller.signal.aborted) return;
      const message = describe(e);
      setCompileError(message);
      void api
        .exportClientError(record.id, { version, message: message.slice(0, 300) })
        .catch((error) => onError(describe(error)));
    });
    return () => {
      alive = false;
      controller.abort();
    };
  }, [specJson, assetsJson, sourcesJson, briefJson, version, record.id, motion, onError]);

  // 预览外壳只接收当前 iframe 窗口、当前随机标识的版面数值，不接收正文。
  useEffect(() => {
    function receive(event: MessageEvent) {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as { type?: string; nonce?: string } & Partial<LayoutChecks>;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'st-ready') {
        frame.current.contentWindow?.postMessage({ type: 'st-motion', motion, nonce: nonce.current }, '*');
        return;
      }
      if (data.type !== 'st-layout' || data.nonce !== nonce.current) return;
      const { type, nonce: received, ...values } = data;
      const result = layoutChecksSchema.safeParse({ ...values, contrast: [] });
      if (!result.success) {
        onError('预览返回的版面信息无效。');
        return;
      }
      const checks = result.data;
      setCompileError('');
      setCompiled((previous) => (previous ? { ...previous, checks } : previous));
    }
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [motion, onError]);

  useEffect(() => {
    frame.current?.contentWindow?.postMessage({ type: 'st-motion', motion, nonce: nonce.current }, '*');
  }, [motion, compiled?.html]);

  // 编译产出的语义 HTML 在沙箱 iframe 中可能早于 onLoad 完成就被测量；这里在首次渲染后补发一次请求。
  useEffect(() => {
    if (!compiled?.html) return;
    const timer = window.setTimeout(() => {
      frame.current?.contentWindow?.postMessage({ type: 'st-measure', nonce: nonce.current }, '*');
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [compiled?.html, device]);

  useEffect(() => {
    if (!compiled?.html || compiled.checks) return;
    const timer = window.setTimeout(() => {
      const message = '预览未能完成版面检查，请重新打开作品。';
      setCompileError(message);
      void api.exportClientError(record.id, { version, message }).catch((error) => onError(describe(error)));
    }, 15000);
    return () => window.clearTimeout(timer);
  }, [compiled?.html, compiled?.checks, record.id, version, onError]);

  // 编译完成并收到版面测量后上报一次（同一字节只报一次）。
  const report = useCallback(
    async (state: CheckState) => {
      if (!state.checks) return;
      const broken = state.checks.brokenImages;
      const key = JSON.stringify([version, state.bytes, state.checks]);
      if (reported.current === key) return;
      reported.current = key;
      try {
        if (broken) {
          await api.exportClientError(record.id, { version, message: '有图片无法显示，请替换或移除后再下载。' });
          return;
        }
        await api.exportCompiled(record.id, {
          version,
          bytes: state.bytes,
          imageCount: state.imageCount,
          checks: { ...state.checks, contrast: state.warnings.filter((w) => w.includes('对比度')) },
        });
      } catch (e) {
        reported.current = '';
        onError(describe(e));
      }
    },
    [record.id, version, onError]
  );

  useEffect(() => {
    if (!compiled?.checks) return;
    void report(compiled);
  }, [compiled, report]);

  function onFrameLoad() {
    const child = frame.current?.contentWindow;
    if (!child) return;
    nonce.current = crypto.randomUUID();
    const send = () => child.postMessage({ type: 'st-measure', nonce: nonce.current }, '*');
    send();
    window.clearTimeout(measureTimer.current);
    measureTimer.current = window.setTimeout(send, 600);
  }

  function scrollToScene(sceneId: string) {
    frame.current?.contentWindow?.postMessage({ type: 'st-scroll', scene: sceneId, nonce: nonce.current }, '*');
  }
  useEffect(() => () => window.clearTimeout(measureTimer.current), []);
  return { frame, compiled, compileError, onFrameLoad, scrollToScene };
}
