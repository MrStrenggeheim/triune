// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import SwiftUI
import UIKit

@MainActor
struct NativeTranscriptView: UIViewControllerRepresentable {
  let state: NativeTranscriptState
  let send: NativeSend

  func makeUIViewController(context: Context) -> NativeTranscriptController {
    NativeTranscriptController()
  }

  func updateUIViewController(_ controller: NativeTranscriptController, context: Context) {
    controller.update(state, send: send)
  }
}

private final class TranscriptCollection: UICollectionView {
  var reconcile: (() -> Void)?

  override func layoutSubviews() {
    super.layoutSubviews()
    reconcile?()
  }
}

@MainActor
final class NativeTranscriptController: UIViewController, UICollectionViewDelegate,
  UICollectionViewDataSourcePrefetching
{
  private typealias Position = NativeTranscriptPosition
  private enum Interaction { case idle, scrolling, jumping }
  private let collection: TranscriptCollection = {
    var config = UICollectionLayoutListConfiguration(appearance: .plain)
    config.showsSeparators = false
    config.backgroundColor = .clear
    return TranscriptCollection(
      frame: .zero, collectionViewLayout: UICollectionViewCompositionalLayout.list(using: config))
  }()
  private let jump = UIButton(type: .system)
  private let loading = UIActivityIndicatorView(style: .medium)
  private var jumpBottom: NSLayoutConstraint?
  private var jumpTop: NSLayoutConstraint?
  private var source: UICollectionViewDiffableDataSource<Int, String>?
  private var rows: [String: NativeTranscriptState.Row] = [:]
  private var state: NativeTranscriptState?
  private var send: NativeSend?
  private var reading: Position?
  private var following = true
  private var interaction = Interaction.idle
  private var applying = false
  private var initiallyPlaced = false
  private var requested: Position.Page?
  private var fillBudget = 4
  private var inFlight = Set<String>()
  private weak var selection: UITextView?
  private var motion: CADisplayLink?
  private var previousY: CGFloat = 0

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = DesignTokens.nativeBackground
    collection.backgroundColor = .clear
    collection.contentInsetAdjustmentBehavior = .never
    collection.alwaysBounceVertical = true
    collection.allowsSelection = false
    collection.selfSizingInvalidation = .enabledIncludingConstraints
    collection.delegate = self
    collection.prefetchDataSource = self
    collection.register(NativeTranscriptCell.self, forCellWithReuseIdentifier: "message")
    source = UICollectionViewDiffableDataSource<Int, String>(collectionView: collection) {
      [weak self] collection, path, id in
      guard let self, let row = self.rows[id],
        let cell = collection.dequeueReusableCell(withReuseIdentifier: "message", for: path)
          as? NativeTranscriptCell
      else { return nil }
      cell.performAction = { [weak self] in self?.perform($0) }
      cell.selectionChanged = { [weak self] in self?.select($0) }
      cell.configure(row)
      return cell
    }
    collection.reconcile = { [weak self] in self?.reconcile() }
    var config = UIButton.Configuration.glass()
    config.image = UIImage(systemName: "arrow.down")
    config.cornerStyle = .capsule
    jump.configuration = config
    jump.accessibilityLabel = "Jump to latest"
    jump.isHidden = true
    jump.addAction(UIAction { [weak self] _ in self?.latest() }, for: .primaryActionTriggered)
    for child in [collection, jump, loading] as [UIView] {
      view.addSubview(child)
      child.translatesAutoresizingMaskIntoConstraints = false
    }
    let margins = view.layoutMarginsGuide
    jumpTop = jump.topAnchor.constraint(equalTo: margins.topAnchor)
    jumpBottom = jump.bottomAnchor.constraint(equalTo: margins.bottomAnchor)
    jumpBottom?.isActive = true
    NSLayoutConstraint.activate([
      collection.topAnchor.constraint(equalTo: view.topAnchor),
      collection.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      collection.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      collection.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      jump.trailingAnchor.constraint(equalTo: margins.trailingAnchor),
      jump.widthAnchor.constraint(equalTo: jump.heightAnchor),
      jump.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
      loading.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      loading.topAnchor.constraint(equalTo: margins.topAnchor),
    ])
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    stopMotion()
  }

  private var bottom: CGFloat {
    max(0, collection.contentSize.height - collection.bounds.height)
  }

  private func capture(retaining ids: Set<String>) -> Position? {
    let visible: [(String, CGRect)] = collection.indexPathsForVisibleItems.compactMap { path in
      guard let id = source?.itemIdentifier(for: path),
        let frame = collection.layoutAttributesForItem(at: path)?.frame
      else { return nil }
      return (id, frame)
    }
    return Position.capture(visible, top: collection.contentOffset.y, retaining: ids)
  }

  func update(_ next: NativeTranscriptState, send: @escaping NativeSend) {
    loadViewIfNeeded()
    self.send = send
    guard next != state, let source else { return }
    let previous = state
    state = next
    if next.loading { loading.startAnimating() } else { loading.stopAnimating() }
    if next.older != previous?.older || next.newer != previous?.newer { requested = nil }
    guard next.rows != previous?.rows else {
      updateJump()
      return
    }

    let ids = Set(next.rows.map(\.id))
    guard ids.count == next.rows.count else { return }
    let changed = next.rows.compactMap { row -> String? in
      guard let old = rows[row.id], old != row else { return nil }
      return row.id
    }
    let atBottom = bottom - collection.contentOffset.y <= 1
    let manual = collection.isDragging || collection.isDecelerating
    if previous == nil {
      if let id = next.restore, ids.contains(id) {
        reading = Position(id: id, offset: next.offset)
        following = false
      } else if next.windowed {
        following = false
        reading = next.rows.first.map { Position(id: $0.id, offset: 0) }
      }
    } else if manual || selection != nil || !following || !next.follow {
      reading = capture(retaining: ids) ?? reading
      following = false
      stopMotion()
    }

    applying = true
    rows = Dictionary(uniqueKeysWithValues: next.rows.map { ($0.id, $0) })
    var snapshot = NSDiffableDataSourceSnapshot<Int, String>()
    snapshot.appendSections([0])
    snapshot.appendItems(next.rows.map(\.id))
    snapshot.reconfigureItems(changed)
    source.apply(snapshot, animatingDifferences: false)
    collection.layoutIfNeeded()
    applying = false
    // During a fling the prepend may land before the end-drag callback.
    // Correct its displacement once, then let the gesture own subsequent movement.
    if manual, let reading, let path = source.indexPath(for: reading.id),
      let frame = collection.layoutAttributesForItem(at: path)?.frame
    {
      move(to: reading.target(rowTop: frame.minY, bottom: bottom))
    }
    if initiallyPlaced && following && (atBottom || motion != nil)
      && next.rows.first?.id == previous?.rows.first?.id
    {
      approachBottom()
    }
    reconcile()
  }

  // Self-sizing estimates can settle after a diff, rotation or keyboard resize.
  // Keep correcting against row identity until a reader gesture takes over.
  private func reconcile() {
    guard !applying, collection.bounds.height > 0, !rows.isEmpty else { return }
    if !collection.isDragging && !collection.isDecelerating && motion == nil {
      if following {
        move(to: bottom)
      } else if let reading, let path = source?.indexPath(for: reading.id),
        let frame = collection.layoutAttributesForItem(at: path)?.frame
      {
        move(to: reading.target(rowTop: frame.minY, bottom: bottom))
      }
    }
    initiallyPlaced = true
    updateJump()
    if bottom == 0, fillBudget > 0 { prefetch(older: true) }
  }

  private func move(to y: CGFloat) {
    guard abs(collection.contentOffset.y - y) > 0.5 else { return }
    collection.contentOffset = CGPoint(x: 0, y: y)
    previousY = y
  }

  private func updateJump() {
    jump.isHidden = state?.windowed != true && bottom - collection.contentOffset.y <= 1
    var useTop = false
    if let selection, let range = selection.selectedTextRange {
      let rect = selection.convert(selection.firstRect(for: range), to: view)
      useTop = rect.midY > view.bounds.midY
    }
    if jumpTop?.isActive != useTop {
      jumpTop?.isActive = false
      jumpBottom?.isActive = !useTop
      jumpTop?.isActive = useTop
    }
  }

  private func select(_ textView: UITextView) {
    if textView.selectedRange.length > 0 {
      if interaction == .jumping { interaction = .idle }
      if selection !== textView {
        (selection as? NativeSelectionTextView)?.clearSelection()
        selection = textView
      }
      stopMotion()
      following = false
      reading = capture(retaining: Set(rows.keys))
    } else if selection === textView {
      selection = nil
      if bottom - collection.contentOffset.y <= 1 && state?.windowed != true { following = true }
    }
    updateJump()
  }

  private func perform(_ action: NativeAction) {
    guard let send, inFlight.insert(action.type).inserted else { return }
    Task { @MainActor [weak self] in
      let accepted = await send(action)
      guard let self else { return }
      self.inFlight.remove(action.type)
      if action.type == "latest", self.interaction == .jumping {
        self.interaction = .idle
        // Closing a history window replaces this controller with a new live transcript.
        guard accepted, self.state?.windowed == false else { return }
        self.following = true
        self.reading = nil
        self.approachBottom()
      }
      if accepted && ["reply", "ask", "sendTo"].contains(action.type) {
        (self.selection as? NativeSelectionTextView)?.clearSelection()
      }
    }
  }

  private func latest() {
    guard interaction != .jumping else { return }
    interaction = .jumping
    collection.stopScrollingAndZooming()
    stopMotion()
    (selection as? NativeSelectionTextView)?.clearSelection()
    selection = nil
    following = false
    reading = capture(retaining: Set(rows.keys)) ?? reading
    updateJump()
    perform(NativeAction("latest"))
  }

  private func approachBottom() {
    if UIAccessibility.isReduceMotionEnabled {
      stopMotion()
      move(to: bottom)
      return
    }
    let approach = min(160, collection.bounds.height / 3)
    if collection.contentOffset.y < bottom - approach { move(to: bottom - approach) }
    guard motion == nil, bottom - collection.contentOffset.y > 0.5 else { return }
    let link = CADisplayLink(target: self, selector: #selector(step(_:)))
    motion = link
    link.add(to: .main, forMode: .common)
  }

  @objc private func step(_ link: CADisplayLink) {
    let remaining = bottom - collection.contentOffset.y
    if remaining <= 1 || !following || view.window == nil {
      stopMotion()
      if following { move(to: bottom) }
      return
    }
    // Same time constant as chatScrollPreference. Retarget every frame while text grows.
    let fraction = 1 - exp(-(link.targetTimestamp - link.timestamp) / 0.047)
    move(to: min(bottom, collection.contentOffset.y + max(1, remaining * CGFloat(fraction))))
  }

  private func stopMotion() {
    motion?.invalidate()
    motion = nil
  }

  private func prefetch(older: Bool) {
    guard !applying, interaction != .jumping, let state, let send,
      let page = Position.page(
        top: collection.contentOffset.y, bottom: bottom,
        height: collection.bounds.height, towardOlder: older, state: state),
      requested != page
    else { return }
    requested = page
    if bottom == 0 { fillBudget -= 1 }
    Task { @MainActor [weak self] in
      let accepted = await send(NativeAction(page.direction, id: page.cursor))
      if !accepted && self?.requested == page { self?.requested = nil }
    }
  }

  func collectionView(_ collectionView: UICollectionView, prefetchItemsAt indexPaths: [IndexPath]) {
    guard let first = collectionView.indexPathsForVisibleItems.min(), !following else { return }
    prefetch(older: indexPaths.contains { $0 < first })
  }

  func scrollViewWillBeginDragging(_ scrollView: UIScrollView) {
    interaction = .scrolling
    stopMotion()
    fillBudget = 0
    following = false
    reading = nil
    previousY = scrollView.contentOffset.y
    if state?.loading == false { requested = nil }
  }

  func scrollViewDidScroll(_ scrollView: UIScrollView) {
    guard !applying else { return }
    updateJump()
    if scrollView.isDragging || scrollView.isDecelerating {
      let y = scrollView.contentOffset.y
      if y != previousY { prefetch(older: y < previousY) }
      previousY = y
    }
  }

  func scrollViewDidEndDragging(_ scrollView: UIScrollView, willDecelerate decelerate: Bool) {
    if !decelerate { finishReadingGesture() }
  }

  func scrollViewDidEndDecelerating(_ scrollView: UIScrollView) { finishReadingGesture() }

  private func finishReadingGesture() {
    guard interaction == .scrolling else { return }
    interaction = .idle
    following = bottom - collection.contentOffset.y <= 1 && state?.windowed != true
    if following {
      reading = nil
      perform(NativeAction("latest"))
    } else if let position = capture(retaining: Set(rows.keys)) {
      reading = position
      perform(NativeAction("position", id: position.id, index: Int(position.offset.rounded())))
    }
    updateJump()
  }
}
