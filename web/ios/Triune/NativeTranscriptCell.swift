// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0
// Required Notice: Copyright 2026 MrStrenggeheim. Triune (https://github.com/MrStrenggeheim/triune).
import UIKit

@MainActor
final class NativeTranscriptCell: UICollectionViewCell {
  private let stack = UIStackView()
  private let header = UIImageView()
  private lazy var headerHeight = header.heightAnchor.constraint(equalToConstant: 0)
  private let body = NativeSelectionTextView()
  private let status = UILabel()
  private let details = UIButton(type: .system)
  private let footer = UIStackView()
  private let time = UILabel()
  private var row: NativeTranscriptState.Row?
  var performAction: ((NativeAction) -> Void)? {
    didSet { body.performAction = performAction }
  }
  var selectionChanged: ((UITextView) -> Void)? {
    didSet { body.selectionChanged = selectionChanged }
  }

  override init(frame: CGRect) {
    super.init(frame: frame)
    stack.axis = .vertical
    stack.spacing = UIStackView.spacingUseSystem
    stack.translatesAutoresizingMaskIntoConstraints = false
    contentView.directionalLayoutMargins = NSDirectionalEdgeInsets(
      top: 8, leading: 20, bottom: 8, trailing: 20)
    contentView.addSubview(stack)
    let guide = contentView.readableContentGuide
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
      stack.topAnchor.constraint(equalTo: contentView.layoutMarginsGuide.topAnchor),
      stack.bottomAnchor.constraint(equalTo: contentView.layoutMarginsGuide.bottomAnchor),
    ])
    [header, body, status, details, footer].forEach(stack.addArrangedSubview)
    header.contentMode = .scaleAspectFit
    header.isAccessibilityElement = true
    header.accessibilityLabel = "Triune"
    // The vector asset's natural size must yield to the text line, and the line to stack hiding.
    header.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    header.setContentCompressionResistancePriority(.defaultLow, for: .vertical)
    headerHeight.priority = UILayoutPriority(999)
    headerHeight.isActive = true
    header.widthAnchor.constraint(equalTo: header.heightAnchor, multiplier: 1734.0 / 454.0)
      .isActive = true
    status.numberOfLines = 0
    status.font = .preferredFont(forTextStyle: .subheadline)
    status.textColor = .secondaryLabel
    status.adjustsFontForContentSizeCategory = true
    details.contentHorizontalAlignment = .leading
    sizeForTouch(details)
    details.addAction(UIAction { [weak self] _ in self?.act("web") }, for: .primaryActionTriggered)
    footer.alignment = .center
    time.font = .preferredFont(forTextStyle: .caption1)
    time.textColor = .secondaryLabel
    time.adjustsFontForContentSizeCategory = true
    time.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    registerForTraitChanges([
      UITraitUserInterfaceStyle.self, UITraitPreferredContentSizeCategory.self,
    ]) {
      (cell: NativeTranscriptCell, _: UITraitCollection) in
      if let row = cell.row { cell.configure(row) }
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { nil }

  private func sizeForTouch(_ button: UIButton) {
    for dimension in [button.widthAnchor, button.heightAnchor] {
      let minimum = dimension.constraint(greaterThanOrEqualToConstant: 44)
      minimum.priority = UILayoutPriority(999)
      minimum.isActive = true
    }
  }

  override func prepareForReuse() {
    super.prepareForReuse()
    body.openWebMessage = nil
    body.clearSelection()
    row = nil
    performAction = nil
    selectionChanged = nil
  }

  private func act(_ type: String) {
    guard let row else { return }
    performAction?(NativeAction(type, id: row.id))
  }

  func configure(_ next: NativeTranscriptState.Row) {
    let user = next.kind == .user
    let previous = row
    row = next
    stack.alignment = user ? .trailing : .leading
    header.isHidden = next.header != true
    if !header.isHidden {
      let font = UIFont.preferredFont(forTextStyle: .subheadline, compatibleWith: traitCollection)
      headerHeight.constant = font.lineHeight
      header.image = UIImage(
        named: traitCollection.userInterfaceStyle == .dark ? "TriuneLogoReverse" : "TriuneLogo")
    }
    let prose = user || next.kind == .assistant
    body.isHidden = !prose || next.text.isEmpty
    if !body.isHidden { body.configure(next) }
    let useEditMenu =
      user && !body.isHidden && next.detail == nil
      && next.actions?.contains("web") != true
    if useEditMenu {
      body.openWebMessage = { [weak self, id = next.id] in
        guard let self, self.row?.id == id, let performAction = self.performAction else {
          return false
        }
        performAction(NativeAction("web", id: id))
        return true
      }
    } else {
      body.openWebMessage = nil
    }
    status.isHidden = next.kind != .status
    status.text = status.isHidden ? nil : next.text
    let label = prose ? next.detail : next.text
    details.isHidden = label == nil || !status.isHidden
    if !details.isHidden {
      var config = UIButton.Configuration.plain()
      config.title = label
      config.titleLineBreakMode = .byWordWrapping
      config.image = UIImage(systemName: "chevron.right")
      config.imagePlacement = .trailing
      config.imagePadding = layoutMargins.right
      config.buttonSize = prose ? .medium : .small
      config.baseForegroundColor = next.kind == .error ? .systemRed : .label
      if prose {
        config.cornerStyle = .medium
        config.background.backgroundColor = .secondarySystemBackground
        config.background.strokeColor = .separator
        config.background.strokeWidth = 1 / max(1, traitCollection.displayScale)
      }
      details.configuration = config
      details.accessibilityHint = "Show full details in web chat"
    }

    if previous?.id == next.id, previous?.actions == next.actions,
      previous?.timestamp == next.timestamp, previous?.detail == next.detail,
      previous?.kind == next.kind, previous?.text.isEmpty == next.text.isEmpty
    {
      return
    }
    for subview in footer.arrangedSubviews {
      subview.removeFromSuperview()
    }
    let commands = [
      ("copy", "Copy message", "doc.on.doc"),
      ("fork", "Fork from here", "arrow.triangle.branch"),
      ("link", "Copy link", "link"),
      ("report", "Report", "flag"),
      ("web", "Show full web message", "ellipsis"),
    ]
    for (type, title, symbol) in commands
    where next.actions?.contains(type) == true
      || (type == "web" && prose && next.detail == nil && !useEditMenu)
    {
      let button = UIButton(type: .system)
      var config = UIButton.Configuration.plain()
      config.buttonSize = .small
      config.image = UIImage(systemName: symbol)
      config.baseForegroundColor = .label
      button.configuration = config
      button.accessibilityLabel = title
      button.addAction(UIAction { [weak self] _ in self?.act(type) }, for: .primaryActionTriggered)
      footer.addArrangedSubview(button)
      sizeForTouch(button)
    }
    if let timestamp = next.timestamp {
      time.text = timestamp
      footer.addArrangedSubview(time)
    }
    footer.isHidden = footer.arrangedSubviews.isEmpty
  }
}
