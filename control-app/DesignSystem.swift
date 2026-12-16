import SwiftUI

enum AppPalette {
    static let canvas = Color(hex: 0xF4F7FB)
    static let surface = Color.white
    static let rowSurface = Color(hex: 0xF8FAFD)
    static let rowHover = Color(hex: 0xF1F5FC)
    static let navy = Color(hex: 0x17324D)
    static let slate = Color(hex: 0x5C6B7A)
    static let line = Color(hex: 0xDCE4EE)
    static let blue = Color(hex: 0x2F6BFF)
    static let blueSoft = Color(hex: 0xEAF1FF)
    static let teal = Color(hex: 0x0B8F87)
    static let tealSoft = Color(hex: 0xE4F6F3)
    static let amber = Color(hex: 0xB66A00)
    static let amberSoft = Color(hex: 0xFFF3DD)
    static let red = Color(hex: 0xC33D4A)
    static let redSoft = Color(hex: 0xFDECEF)
    static let purple = Color(hex: 0x7157C8)
    static let purpleSoft = Color(hex: 0xF0ECFF)
}

extension Color {
    init(hex: UInt32, opacity: Double = 1) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255,
            green: Double((hex >> 8) & 0xFF) / 255,
            blue: Double(hex & 0xFF) / 255,
            opacity: opacity
        )
    }
}

struct SectionCard<Content: View>: View {
    let title: String
    let subtitle: String?
    let accent: Color
    @ViewBuilder let content: Content

    init(title: String, subtitle: String? = nil, accent: Color = AppPalette.blue, @ViewBuilder content: () -> Content) {
        self.title = title
        self.subtitle = subtitle
        self.accent = accent
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top, spacing: 12) {
                RoundedRectangle(cornerRadius: 2)
                    .fill(accent)
                    .frame(width: 4, height: subtitle == nil ? 24 : 42)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(AppPalette.navy)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 12))
                            .foregroundStyle(AppPalette.slate)
                    }
                }
                Spacer()
            }
            content
        }
        .padding(18)
        .background(AppPalette.surface)
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(AppPalette.line, lineWidth: 1))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .shadow(color: AppPalette.navy.opacity(0.045), radius: 10, y: 4)
    }
}

struct StatusBadge: View {
    let text: String
    let tone: Tone

    enum Tone { case blue, success, warning, danger, neutral, purple }

    static func taskTone(_ state: String?) -> Tone {
        switch state {
        case "SUCCEEDED": return .success
        case "FAILED": return .danger
        case "WAITING_INPUT", "NEEDS_RECONCILIATION": return .warning
        case "RUNNING", "PREPARING", "QUEUED", "CANCEL_REQUESTED": return .blue
        default: return .neutral
        }
    }

    private var colors: (Color, Color) {
        switch tone {
        case .blue: return (AppPalette.blue, AppPalette.blueSoft)
        case .success: return (AppPalette.teal, AppPalette.tealSoft)
        case .warning: return (AppPalette.amber, AppPalette.amberSoft)
        case .danger: return (AppPalette.red, AppPalette.redSoft)
        case .neutral: return (AppPalette.slate, Color(hex: 0xEEF2F6))
        case .purple: return (AppPalette.purple, AppPalette.purpleSoft)
        }
    }

    var body: some View {
        Text(text)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(colors.0)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(colors.1)
            .clipShape(Capsule())
    }
}

struct MetricCard: View {
    let label: String
    let value: String
    let detail: String
    let icon: String
    let tint: Color

    var body: some View {
        HStack(spacing: 13) {
            Image(systemName: icon)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 36, height: 36)
                .background(tint.opacity(0.11))
                .clipShape(RoundedRectangle(cornerRadius: 10))
            VStack(alignment: .leading, spacing: 2) {
                Text(label).font(.caption).foregroundStyle(AppPalette.slate)
                Text(value).font(.system(size: 20, weight: .bold, design: .rounded)).foregroundStyle(AppPalette.navy)
                Text(detail).font(.caption2).foregroundStyle(AppPalette.slate)
            }
            Spacer()
        }
        .padding(14)
        .background(AppPalette.surface)
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(AppPalette.line))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

struct InlineNotice: View {
    let icon: String
    let text: String
    let tone: StatusBadge.Tone

    private var color: Color {
        switch tone {
        case .success: return AppPalette.teal
        case .warning: return AppPalette.amber
        case .danger: return AppPalette.red
        case .purple: return AppPalette.purple
        case .blue: return AppPalette.blue
        case .neutral: return AppPalette.slate
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: icon).foregroundStyle(color)
            Text(text).font(.system(size: 12)).foregroundStyle(AppPalette.navy)
            Spacer()
        }
        .padding(12)
        .background(color.opacity(0.08))
        .clipShape(RoundedRectangle(cornerRadius: 10))
    }
}

struct PageHeader: View {
    let title: String
    let subtitle: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.system(size: 27, weight: .bold, design: .rounded)).foregroundStyle(AppPalette.navy)
            Text(subtitle).font(.system(size: 13)).foregroundStyle(AppPalette.slate)
        }
    }
}

/// A platform-native button whose hit target matches the full visual row.
/// Use only when the row has one action. Rows containing toggles, pickers, or
/// destructive actions must keep their controls as separate siblings.
struct FullWidthActionRow<Label: View>: View {
    let minHeight: CGFloat
    let cornerRadius: CGFloat
    let action: () -> Void
    @ViewBuilder let label: Label

    @State private var isHovering = false

    init(
        minHeight: CGFloat = 44,
        cornerRadius: CGFloat = 8,
        action: @escaping () -> Void,
        @ViewBuilder label: () -> Label
    ) {
        self.minHeight = minHeight
        self.cornerRadius = cornerRadius
        self.action = action
        self.label = label()
    }

    var body: some View {
        Button(action: action) {
            label
                .frame(maxWidth: .infinity, minHeight: minHeight, alignment: .leading)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .background(isHovering ? AppPalette.rowHover : Color.clear)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.12)) { isHovering = hovering }
        }
    }
}

/// A compact secondary action with a predictable pointer and keyboard target.
struct CompactActionButton: View {
    let title: String
    let systemImage: String?
    let tint: Color
    let action: () -> Void

    init(
        _ title: String,
        systemImage: String? = nil,
        tint: Color = AppPalette.blue,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.tint = tint
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Group {
                if let systemImage {
                    Label(title, systemImage: systemImage)
                } else {
                    Text(title)
                }
            }
            .font(.system(size: 12, weight: .semibold))
            .padding(.horizontal, 8)
            .frame(minHeight: 32)
            .contentShape(Rectangle())
        }
        .buttonStyle(.borderless)
        .foregroundStyle(tint)
    }
}

enum LabeledSwitchRowPresentation: Equatable {
    case card
    case divided
}

/// Keeps pointer and keyboard behavior predictable on macOS: the descriptive
/// area and the native switch are sibling controls, so either can change the
/// same binding without nesting interactive elements. VoiceOver only exposes
/// the native switch.
struct SwitchActionRow<Label: View>: View {
    let accessibilityTitle: String
    let accessibilityHint: String
    let tint: Color
    let presentation: LabeledSwitchRowPresentation
    @Binding var isOn: Bool
    @ViewBuilder let label: Label

    @State private var isLabelHovering = false

    init(
        accessibilityTitle: String,
        accessibilityHint: String,
        tint: Color,
        presentation: LabeledSwitchRowPresentation,
        isOn: Binding<Bool>,
        @ViewBuilder label: () -> Label
    ) {
        self.accessibilityTitle = accessibilityTitle
        self.accessibilityHint = accessibilityHint
        self.tint = tint
        self.presentation = presentation
        self._isOn = isOn
        self.label = label()
    }

    private var rowHeight: CGFloat { presentation == .card ? 62 : 44 }
    private var horizontalInset: CGFloat { presentation == .card ? 12 : 0 }

    var body: some View {
        HStack(spacing: 0) {
            Button {
                isOn.toggle()
            } label: {
                label
                    .padding(.leading, horizontalInset)
                    .padding(.trailing, 12)
                    .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHidden(true)
            .focusable(false)

            Toggle(accessibilityTitle, isOn: $isOn)
                .labelsHidden()
                .toggleStyle(.switch)
                .tint(tint)
                .padding(.trailing, horizontalInset)
                .accessibilityLabel(Text(accessibilityTitle))
                .accessibilityHint(Text(accessibilityHint))
                .accessibilityValue(Text(isOn ? "已开启" : "已关闭"))
        }
        .frame(maxWidth: .infinity, minHeight: rowHeight, alignment: .leading)
        .background(isLabelHovering ? AppPalette.rowHover : presentation == .card ? AppPalette.rowSurface : Color.clear)
        .overlay {
            if presentation == .card {
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(AppPalette.line)
            }
        }
        .overlay(alignment: .bottom) {
            if presentation == .divided { Divider() }
        }
        .clipShape(RoundedRectangle(cornerRadius: presentation == .card ? 10 : 0, style: .continuous))
        .onHover { hovering in
            withAnimation(.easeOut(duration: 0.12)) { isLabelHovering = hovering }
        }
    }
}

/// A switch row that keeps the native Toggle behavior while giving the full
/// label area a hit target and an explicit VoiceOver name, hint, and value.
struct LabeledSwitchRow: View {
    let title: String
    let detail: String
    let tint: Color
    let presentation: LabeledSwitchRowPresentation
    @Binding var isOn: Bool

    var body: some View {
        SwitchActionRow(
            accessibilityTitle: title,
            accessibilityHint: detail,
            tint: tint,
            presentation: presentation,
            isOn: $isOn
        ) {
            HStack(spacing: 11) {
                if presentation == .card {
                    Circle()
                        .fill(tint)
                        .frame(width: 7, height: 7)
                }
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: 13, weight: .medium))
                        .foregroundStyle(AppPalette.navy)
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(AppPalette.slate)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 12)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

extension View {
    func consolePagePadding() -> some View {
        padding(24)
    }
}
