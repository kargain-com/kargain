/**
 * Small document for mounting listing surfaces in Node. The indexing identity
 * includes pnpm-lock.yaml, so the mount tests do not add a DOM package.
 */

type Listener = (event: MiniEvent) => void;

export class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  target: MiniNode | null = null;
  currentTarget: MiniNode | null = null;
  defaultPrevented = false;
  private stopped = false;
  button = 0;
  ctrlKey = false;
  key = "";
  constructor(
    type: string,
    init?: { bubbles?: boolean; cancelable?: boolean; key?: string },
  ) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.cancelable = init?.cancelable ?? false;
    this.key = init?.key ?? "";
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
  stopPropagation(): void {
    this.stopped = true;
  }
  get propagationStopped(): boolean {
    return this.stopped;
  }
}

export class MiniNode {
  nodeType = 1;
  nodeName = "";
  parentNode: MiniNode | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: MiniDocument;
  private listeners = new Map<string, Set<Listener>>();

  constructor(ownerDocument: MiniDocument) {
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): MiniNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): MiniNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): MiniNode | null {
    if (this.parentNode == null) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return this.parentNode.childNodes[i + 1] ?? null;
  }
  get previousSibling(): MiniNode | null {
    if (this.parentNode == null) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? this.parentNode.childNodes[i - 1]! : null;
  }
  get parentElement(): MiniElement | null {
    return this.parentNode instanceof MiniElement ? this.parentNode : null;
  }
  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value: string) {
    this.childNodes = [];
    if (value.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    }
  }
  get nodeValue(): string | null {
    return this.textContent;
  }
  set nodeValue(value: string | null) {
    this.textContent = value ?? "";
  }

  appendChild<T extends MiniNode>(child: T): T {
    if (child.parentNode != null) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends MiniNode>(child: T, before: MiniNode | null): T {
    if (before == null) return this.appendChild(child);
    if (child.parentNode != null) child.parentNode.removeChild(child);
    const i = this.childNodes.indexOf(before);
    child.parentNode = this;
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, child);
    return child;
  }
  removeChild<T extends MiniNode>(child: T): T {
    const i = this.childNodes.indexOf(child);
    if (i >= 0) this.childNodes.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  remove(): void {
    this.parentNode?.removeChild(this);
  }
  replaceChildren(...nodes: MiniNode[]): void {
    for (const child of [...this.childNodes]) this.removeChild(child);
    for (const node of nodes) this.appendChild(node);
  }
  insertAdjacentElement(position: string, element: MiniNode): MiniNode {
    if (position === "afterbegin") {
      this.insertBefore(element, this.firstChild);
      return element;
    }
    if (position === "beforeend") {
      this.appendChild(element);
      return element;
    }
    if (this.parentNode == null) return element;
    if (position === "beforebegin") {
      this.parentNode.insertBefore(element, this);
      return element;
    }
    this.parentNode.insertBefore(element, this.nextSibling);
    return element;
  }
  contains(other: MiniNode | null): boolean {
    let cursor: MiniNode | null = other;
    while (cursor != null) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }
  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: MiniEvent): boolean {
    event.target = this;
    let cursor: MiniNode | null = this;
    while (cursor != null) {
      event.currentTarget = cursor;
      for (const listener of cursor.listeners.get(event.type) ?? []) {
        listener(event);
      }
      if (!event.bubbles || event.propagationStopped) break;
      cursor = cursor.parentNode;
    }
    return !event.defaultPrevented;
  }
}

export class MiniText extends MiniNode {
  nodeType = 3;
  nodeName = "#text";
  data: string;
  constructor(ownerDocument: MiniDocument, data: string) {
    super(ownerDocument);
    this.data = data;
  }
  override get textContent(): string {
    return this.data;
  }
  override set textContent(value: string) {
    this.data = value;
  }
  override get nodeValue(): string {
    return this.data;
  }
  override set nodeValue(value: string | null) {
    this.data = value ?? "";
  }
}

export class MiniElement extends MiniNode {
  tagName: string;
  nodeName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  style: {
    animationFillMode: string;
    cssText: string;
    setProperty: (name: string, value: string) => void;
    removeProperty: (name: string) => string;
    getPropertyValue: (name: string) => string;
    [key: string]: unknown;
  } = (() => {
    const style: {
      animationFillMode: string;
      cssText: string;
      setProperty: (name: string, value: string) => void;
      removeProperty: (name: string) => string;
      getPropertyValue: (name: string) => string;
      [key: string]: unknown;
    } = {
      animationFillMode: "",
      cssText: "",
      setProperty(name: string, value: string) {
        style[name] = value;
      },
      removeProperty(name: string) {
        const prev = String(style[name] ?? "");
        delete style[name];
        return prev;
      },
      getPropertyValue(name: string) {
        return String(style[name] ?? "");
      },
    };
    return style;
  })();
  className = "";
  disabled = false;
  hidden = false;
  checked = false;
  type = "";
  tabIndex = -1;
  private valueState = "";
  get value(): string {
    return this.valueState;
  }
  set value(next: string) {
    this.valueState = next;
  }

  constructor(ownerDocument: MiniDocument, tagName: string) {
    super(ownerDocument);
    this.tagName = tagName.toUpperCase();
    this.nodeName = this.tagName;
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }
  set id(value: string) {
    this.setAttribute("id", value);
  }
  get children(): MiniElement[] {
    return this.childNodes.filter(
      (child): child is MiniElement => child instanceof MiniElement,
    );
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    if (name === "class" || name === "className") this.className = value;
    if (name === "id") this.attributes.set("id", value);
    if (name === "disabled") this.disabled = true;
    if (name === "type") this.type = value;
    if (name === "value") this.value = value;
  }
  get options(): MiniElement[] {
    return this.querySelectorAll("option");
  }
  get selectedIndex(): number {
    const opts = this.options;
    const i = opts.findIndex((opt) => opt.value === this.value || opt.hasAttribute("selected"));
    return i;
  }
  getAttribute(name: string): string | null {
    return this.attributes.has(name) ? this.attributes.get(name)! : null;
  }
  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === "disabled") this.disabled = false;
  }
  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }
  override set textContent(value: string) {
    super.textContent = value;
  }
  override get textContent(): string {
    return super.textContent;
  }
  get innerHTML(): string {
    return this.childNodes
      .map((child) =>
        child instanceof MiniText
          ? child.data
          : child instanceof MiniElement
            ? child.outerHTML
            : "",
      )
      .join("");
  }
  set innerHTML(value: string) {
    this.replaceChildren();
    if (value.length > 0) this.textContent = value;
  }
  get outerHTML(): string {
    return `<${this.tagName.toLowerCase()}>${this.innerHTML}</${this.tagName.toLowerCase()}>`;
  }
  querySelector(selector: string): MiniElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): MiniElement[] {
    const out: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      if (node instanceof MiniElement && matches(node, selector)) out.push(node);
      for (const child of node.childNodes) visit(child);
    };
    for (const child of this.childNodes) visit(child);
    return out;
  }
  closest(selector: string): MiniElement | null {
    let cursor: MiniNode | null = this;
    while (cursor != null) {
      if (cursor instanceof MiniElement && matches(cursor, selector)) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }
  focus(): void {
    this.ownerDocument.activeElement = this;
  }
  blur(): void {
    if (this.ownerDocument.activeElement === this) {
      this.ownerDocument.activeElement = this.ownerDocument.body;
    }
  }
  click(): void {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.type === "checkbox") {
      this.checked = !this.checked;
    }
    this.dispatchEvent(new MiniEvent("click", { bubbles: true, cancelable: true }));
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 };
  }
  scrollIntoView(): void {}
  hasPointerCapture(): boolean {
    return false;
  }
  setPointerCapture(): void {}
  releasePointerCapture(): void {}
}

function matches(el: MiniElement, selector: string): boolean {
  if (selector.startsWith("#")) return el.id === selector.slice(1);
  if (selector.startsWith(".")) {
    return el.className.split(/\s+/).includes(selector.slice(1));
  }
  if (selector.startsWith("[") && selector.endsWith("]")) {
    const body = selector.slice(1, -1);
    const eq = body.indexOf("=");
    if (eq < 0) return el.hasAttribute(body);
    const name = body.slice(0, eq);
    const value = body.slice(eq + 1).replaceAll('"', "");
    return el.getAttribute(name) === value;
  }
  return el.tagName === selector.toUpperCase();
}

export class MiniDocumentFragment extends MiniNode {
  override nodeType = 11;
  override nodeName = "#document-fragment";
  constructor(ownerDocument?: MiniDocument) {
    super(
      ownerDocument ??
        ((globalThis as unknown as { document: MiniDocument }).document),
    );
  }
}

export class MiniDocument extends MiniNode {
  nodeType = 9;
  nodeName = "#document";
  documentElement: MiniElement;
  head: MiniElement;
  body: MiniElement;
  defaultView: MiniWindow | null = null;
  activeElement: MiniElement;
  oninput: null = null;

  constructor() {
    super(null as unknown as MiniDocument);
    this.ownerDocument = this;
    this.documentElement = new MiniElement(this, "html");
    this.head = new MiniElement(this, "head");
    this.body = new MiniElement(this, "body");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }

  createElement(tagName: string): MiniElement {
    const el = new MiniElement(this, tagName);
    const tag = tagName.toLowerCase();
    if (tag === "input") el.type = "text";
    if (tag === "button" || tag === "a" || tag === "input" || tag === "select" || tag === "textarea") {
      el.tabIndex = 0;
    }
    return el;
  }
  createElementNS(_ns: string, tagName: string): MiniElement {
    return this.createElement(tagName);
  }
  createTextNode(data: string): MiniText {
    return new MiniText(this, data);
  }
  createComment(data: string): MiniText {
    const node = new MiniText(this, data);
    node.nodeType = 8;
    node.nodeName = "#comment";
    return node;
  }
  createDocumentFragment(): MiniDocumentFragment {
    return new MiniDocumentFragment(this);
  }
  getElementById(id: string): MiniElement | null {
    return this.documentElement.querySelector(`#${id}`);
  }
  createTreeWalker(root: MiniNode, _whatToShow: number, filter?: {
    acceptNode: (node: MiniElement) => number;
  }) {
    const nodes: MiniElement[] = [];
    const visit = (node: MiniNode) => {
      if (node instanceof MiniElement) {
        const verdict = filter?.acceptNode(node) ?? 1;
        if (verdict === 1) nodes.push(node);
      }
      if (node instanceof MiniElement || node === root) {
        for (const child of node.childNodes) visit(child);
      } else {
        for (const child of node.childNodes) visit(child);
      }
    };
    for (const child of root.childNodes) visit(child);
    let index = -1;
    return {
      currentNode: root as MiniNode,
      nextNode() {
        index += 1;
        const next = nodes[index];
        if (next == null) return null;
        this.currentNode = next;
        return next;
      },
    };
  }
  querySelector(selector: string): MiniElement | null {
    return this.documentElement.querySelector(selector);
  }
  querySelectorAll(selector: string): MiniElement[] {
    const self = matches(this.documentElement, selector) ? [this.documentElement] : [];
    return [...self, ...this.documentElement.querySelectorAll(selector)];
  }
}

export class MiniWindow {
  document: MiniDocument;
  private listeners = new Map<string, Set<Listener>>();
  Event = MiniEvent;
  CustomEvent = MiniEvent;
  MouseEvent = MiniEvent;
  PointerEvent = MiniEvent;
  KeyboardEvent = MiniEvent;
  FocusEvent = MiniEvent;
  EventTarget = MiniNode;
  Node = MiniNode;
  Element = MiniElement;
  HTMLElement = MiniElement;
  HTMLButtonElement = MiniElement;
  HTMLInputElement = MiniElement;
  HTMLIFrameElement = class HTMLIFrameElement {};
  HTMLAnchorElement = MiniElement;
  HTMLSelectElement = MiniElement;
  HTMLTextAreaElement = MiniElement;
  HTMLFormElement = MiniElement;
  Comment = MiniText;
  Text = MiniText;
  DocumentFragment = MiniDocumentFragment;
  SVGElement = MiniElement;
  localStorage = memoryStorage();
  CSS = {
    escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, "\\$&"),
  };
  constructor(document: MiniDocument) {
    this.document = document;
    document.defaultView = this;
  }
  getComputedStyle() {
    return {
      animationName: "none",
      display: "block",
      visibility: "visible",
      getPropertyValue: () => "",
    };
  }
  matchMedia() {
    return {
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return false;
      },
    };
  }
  requestAnimationFrame(cb: (time: number) => void): number {
    return setTimeout(() => cb(Date.now()), 0) as unknown as number;
  }
  cancelAnimationFrame(id: number): void {
    clearTimeout(id);
  }
  setTimeout = setTimeout;
  clearTimeout = clearTimeout;
  setInterval = setInterval;
  clearInterval = clearInterval;
  addEventListener(type: string, listener: Listener): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }
  dispatchEvent(event: MiniEvent): boolean {
    event.target = this.document;
    event.currentTarget = this.document;
    for (const listener of this.listeners.get(event.type) ?? []) {
      listener(event);
    }
    return !event.defaultPrevented;
  }
  getSelection() {
    return { removeAllRanges() {}, addRange() {} };
  }
}

function memoryStorage() {
  const store = new Map<string, string>();
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
}

export function installListingBuyPanelDom(): MiniDocument {
  const document = new MiniDocument();
  const window = new MiniWindow(document);
  const assign = (name: string, value: unknown) => {
    Object.defineProperty(globalThis, name, { value, configurable: true });
  };
  assign("window", window);
  assign("document", document);
  assign("HTMLElement", MiniElement);
  assign("HTMLButtonElement", MiniElement);
  assign("HTMLInputElement", MiniElement);
  assign("HTMLIFrameElement", window.HTMLIFrameElement);
  assign("HTMLAnchorElement", MiniElement);
  assign("HTMLSelectElement", MiniElement);
  assign("HTMLOptionElement", MiniElement);
  assign("HTMLTextAreaElement", MiniElement);
  assign("HTMLFormElement", MiniElement);
  assign("Comment", MiniText);
  assign("NodeFilter", {
    SHOW_ELEMENT: 1,
    FILTER_ACCEPT: 1,
    FILTER_SKIP: 3,
    FILTER_REJECT: 2,
  });
  assign("Element", MiniElement);
  assign("Node", MiniNode);
  assign("Text", MiniText);
  assign("DocumentFragment", MiniDocumentFragment);
  assign("Event", MiniEvent);
  assign("CustomEvent", MiniEvent);
  assign("MouseEvent", MiniEvent);
  assign("PointerEvent", MiniEvent);
  assign("KeyboardEvent", MiniEvent);
  assign("FocusEvent", MiniEvent);
  assign("EventTarget", MiniNode);
  assign("SVGElement", MiniElement);
  assign("getComputedStyle", () => window.getComputedStyle());
  assign("CSS", window.CSS);
  assign("requestAnimationFrame", window.requestAnimationFrame.bind(window));
  assign("cancelAnimationFrame", window.cancelAnimationFrame.bind(window));
  assign(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  assign(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  return document;
}
