// Mermaid 13 renders without a document. Never mount the SVG or bind diagram events here.
importScripts('/assets/vendor/mermaid.min.js');

self.onmessage = async ({ data: { source, palette, id } }) => {
  try {
    self.mermaid.initialize({
      startOnLoad: false,
      suppressErrorRendering: true,
      securityLevel: 'strict',
      imageLabels: false,
      output: { cssVariables: false, dataAst: false },
      maxTextSize: 16384,
      maxEdges: 100,
      limits: { maxNodes: 150, maxEdges: 100, maxDepth: 12, maxOutputLength: 800000, maxLayoutWork: 200000 },
      theme: 'base',
      flowchart: {
        curve: 'rounded',
        nodeSpacing: 28,
        rankSpacing: 46,
        padding: 12,
        diagramPadding: 16,
        minNodeWidth: 84,
        wrappingWidth: 240,
      },
      themeVariables: {
        darkMode: String(palette.dark),
        background: palette.surface,
        primaryColor: palette.fill,
        primaryTextColor: palette.text,
        primaryBorderColor: palette.border,
        secondaryColor: palette.highlight,
        secondaryTextColor: palette.text,
        secondaryBorderColor: palette.accent,
        tertiaryColor: palette.group,
        tertiaryBorderColor: palette.groupBorder,
        titleColor: palette.text,
        rowBkg: palette.fill,
        rowAltBkg: palette.group,
        lineColor: palette.line,
        arrowheadColor: palette.line,
        actorRadius: '7',
        actorLineColor: palette.border,
        signalColor: palette.line,
        signalTextColor: palette.text,
        activationBorderColor: palette.accent,
        noteBkgColor: palette.highlight,
        noteBorderColor: palette.accent,
        noteTextColor: palette.text,
        fontFamily: palette.font,
        fontSize: '15px',
        nodePaddingY: '20',
        strokeWidth: '1.35',
        radius: '12',
      },
    });
    const { svg } = await self.mermaid.render(`seed${id}`, source);
    self.postMessage({ svg });
  } catch (error) {
    self.postMessage({
      error: /limit/i.test(error.code || error.message)
        ? '图表过于复杂，请拆成小图。'
        : '无法解析图表，请检查源码语法。',
    });
  }
};
