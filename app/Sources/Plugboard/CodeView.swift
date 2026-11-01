import AppKit
import SwiftUI

/// Code or JSON in a box, in Xcode's colors (see Highlight), with a copy button on hover. A native
/// text view inside: it lays out only the lines on screen, so a result megabytes long scrolls as
/// smoothly as a short one, and selection, copy, and Find (⌘F) work across lines.
struct CodeBlock: View {
	let text: String
	/// What the text is; nil means JSON when it looks like JSON, else plain.
	var language: Highlight.Language?
	var maxHeight: CGFloat = 220
	@State private var hovering = false
	@State private var copied = false

	/// More than this isn't shown (the copy button still copies all of it): past it even a text
	/// view's storage gets heavy.
	private static let most = 5_000_000

	var body: some View {
		CodeView(text: text.utf8.count > Self.most ? shortened(text, to: Self.most) : text, language: language ?? Highlight.guess(text), maxHeight: maxHeight)
			.background(.quaternary.opacity(0.35), in: RoundedRectangle(cornerRadius: 8))
			.clipShape(RoundedRectangle(cornerRadius: 8))
			.overlay(alignment: .topTrailing) {
				if hovering {
					Button {
						copy(text)
						copied = true
						Task {
							try? await Task.sleep(for: .seconds(1.5))
							copied = false
						}
					} label: {
						Image(systemName: copied ? "checkmark" : "doc.on.doc")
							.contentTransition(.symbolEffect(.replace))
							.frame(width: 22, height: 22)
					}
					.buttonStyle(.borderless)
					.background(.regularMaterial, in: RoundedRectangle(cornerRadius: 6))
					.padding(6)
					.help("Copy all")
					.transition(.opacity)
				}
			}
			.onHover { inside in withAnimation(Motion.quick) { hovering = inside } }
	}
}

/// The text view behind CodeBlock: NSTextView on TextKit 2, read-only and selectable. As tall as
/// its text up to `maxHeight`, then it scrolls. Colors are worked out off the main thread and put
/// on when ready; short text is colored at once, so it never shows uncolored first.
struct CodeView: NSViewRepresentable {
	let text: String
	let language: Highlight.Language
	let maxHeight: CGFloat

	static let font = NSFont.monospacedSystemFont(ofSize: NSFont.preferredFont(forTextStyle: .callout).pointSize, weight: .regular)
	private static let inset = NSSize(width: 6, height: 8)

	func makeCoordinator() -> Coordinator { Coordinator() }

	func makeNSView(context: Context) -> NSScrollView {
		// TextKit 1 with non-contiguous layout: it lays out only what is on screen, as TextKit 2
		// would, but TextKit 2 kept every closed view's layout alive (a 1 MB script leaked about
		// 17 MB each time its page opened; measured with the stress bench). This one frees it.
		let storage = NSTextStorage()
		let layout = NSLayoutManager()
		layout.allowsNonContiguousLayout = true
		storage.addLayoutManager(layout)
		let container = NSTextContainer(size: NSSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
		container.widthTracksTextView = true
		layout.addTextContainer(container)
		let textView = CodeTextView(frame: .zero, textContainer: container)
		CodeTextView.alive += 1
		textView.isEditable = false
		textView.isSelectable = true
		textView.isRichText = false
		textView.drawsBackground = false
		textView.usesFindBar = true
		textView.isIncrementalSearchingEnabled = true
		textView.textContainerInset = Self.inset
		textView.isVerticallyResizable = true
		textView.isHorizontallyResizable = false
		textView.autoresizingMask = [.width]
		textView.textContainer?.widthTracksTextView = true
		textView.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
		textView.setAccessibilityLabel("Code")

		let scroll = NSScrollView()
		scroll.documentView = textView
		scroll.drawsBackground = false
		scroll.borderType = .noBorder
		scroll.hasVerticalScroller = true
		scroll.autohidesScrollers = true
		scroll.scrollerStyle = .overlay
		return scroll
	}

	func updateNSView(_ scroll: NSScrollView, context: Context) {
		guard let textView = scroll.documentView as? NSTextView, let storage = textView.textStorage else { return }
		let coordinator = context.coordinator
		guard coordinator.text != text || coordinator.language != language else { return }
		coordinator.text = text
		coordinator.language = language
		coordinator.task?.cancel()
		storage.setAttributedString(NSAttributedString(string: text, attributes: [.font: Self.font, .foregroundColor: NSColor.labelColor]))
		guard language != .plain else { return }
		if text.utf16.count <= 8_000 {
			Self.color(storage, Highlight.ranges(text, as: language))
		} else {
			// Long text: colored off the main thread, then put on if it is still the text shown.
			let text = text
			coordinator.task = Task { @MainActor [weak coordinator, weak storage] in
				let ranges = await Task.detached(priority: .userInitiated) { Highlight.ranges(text, as: language) }.value
				guard !Task.isCancelled, let coordinator, let storage, coordinator.text == text else { return }
				Self.color(storage, ranges)
			}
		}
	}

	static func dismantleNSView(_ scroll: NSScrollView, coordinator: Coordinator) {
		coordinator.task?.cancel()
	}

	/// As tall as the text at this width, up to `maxHeight`. Short text is measured; long text is
	/// surely taller than a box, so it isn't laid out just to find that out.
	func sizeThatFits(_ proposal: ProposedViewSize, nsView: NSScrollView, context: Context) -> CGSize? {
		let width = proposal.width ?? 480
		let lines = text.utf8.reduce(1) { $1 == 10 ? $0 + 1 : $0 }
		guard text.utf16.count <= 20_000, lines <= 400 else { return CGSize(width: width, height: maxHeight) }
		let padding = (nsView.documentView as? NSTextView)?.textContainer?.lineFragmentPadding ?? 5
		let usable = max(40, width - Self.inset.width * 2 - padding * 2)
		let bounds = NSAttributedString(string: text.isEmpty ? " " : text, attributes: [.font: Self.font])
			.boundingRect(with: NSSize(width: usable, height: .greatestFiniteMagnitude), options: [.usesLineFragmentOrigin, .usesFontLeading])
		return CGSize(width: width, height: min(maxHeight, ceil(bounds.height) + Self.inset.height * 2))
	}

	private static func color(_ storage: NSTextStorage, _ ranges: [Highlight.ColoredRange]) {
		guard !ranges.isEmpty else { return }
		let length = storage.length
		storage.beginEditing()
		for colored in ranges where NSMaxRange(colored.range) <= length {
			if let color = Highlight.nsColor(colored.kind) { storage.addAttribute(.foregroundColor, value: color, range: colored.range) }
		}
		storage.endEditing()
	}

	/// Counts the text views alive, for the bench (a view that outlives its page is a leak).
	final class CodeTextView: NSTextView {
		nonisolated(unsafe) static var alive = 0
		deinit { Self.alive -= 1 }
	}

	@MainActor final class Coordinator {
		var text: String?
		var language: Highlight.Language?
		var task: Task<Void, Never>?
	}
}
