import SwiftUI

/// Only the disclosure header toggles. Buttons and inputs in its body remain independent.
struct ConsoleDisclosureStyle: DisclosureGroupStyle {
    func makeBody(configuration: Configuration) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            FullWidthActionRow {
                configuration.isExpanded.toggle()
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: configuration.isExpanded ? "chevron.down" : "chevron.right")
                        .font(.caption.weight(.semibold))
                        .frame(width: 16)
                        .foregroundStyle(AppPalette.slate)
                        .accessibilityHidden(true)
                    configuration.label
                }
                .padding(.horizontal, 6)
            }
            .accessibilityValue(configuration.isExpanded ? "已展开" : "已折叠")
            if configuration.isExpanded {
                configuration.content
            }
        }
    }
}

/// Separate hit regions keep a click on the label from changing the draft by accident.
struct ConsoleStepper<Label: View>: View {
    let title: String
    @Binding var value: Int
    let range: ClosedRange<Int>
    let step: Int
    let editingUnit: String?
    @ViewBuilder let label: Label

    @State private var editing = false
    @State private var entry = ""

    init(_ title: String, value: Binding<Int>, in range: ClosedRange<Int>, step: Int = 1,
         editingUnit: String? = nil, @ViewBuilder label: () -> Label) {
        self.title = title
        _value = value
        self.range = range
        self.step = step
        self.editingUnit = editingUnit
        self.label = label()
    }

    var body: some View {
        HStack(spacing: 6) {
            if let unit = editingUnit {
                FullWidthActionRow(minHeight: 34) {
                    entry = String(value)
                    editing = true
                } label: {
                    HStack(spacing: 6) {
                        label
                        Image(systemName: "pencil").font(.caption).foregroundStyle(AppPalette.slate)
                            .accessibilityHidden(true)
                    }
                    .padding(.trailing, 4)
                }
                .accessibilityHint("输入数值")
                .help("点击输入数值")
                .popover(isPresented: $editing) { editor(unit: unit) }
            } else {
                label.frame(maxWidth: .infinity, alignment: .leading)
            }
            adjust(increasing: false)
            adjust(increasing: true)
        }
    }

    @ViewBuilder private func adjust(increasing: Bool) -> some View {
        let enabled = increasing ? value < range.upperBound : value > range.lowerBound
        let description = (increasing ? "增加" : "减少") + title
        let button = Button {
            let next = increasing ? value + step : value - step
            value = min(range.upperBound, max(range.lowerBound, next))
        } label: {
            Image(systemName: increasing ? "plus" : "minus")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(enabled ? AppPalette.blue : AppPalette.slate)
                .frame(width: 34, height: 32)
                .background(enabled ? AppPalette.blueSoft : AppPalette.canvas, in: RoundedRectangle(cornerRadius: 7))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(description)
        .help(description)
        .disabled(!enabled)
        if #available(macOS 14, *) {
            button.buttonRepeatBehavior(.enabled)
        } else {
            button
        }
    }

    private var validEntry: Int? {
        guard let number = Int(entry.trimmingCharacters(in: .whitespacesAndNewlines)),
              range.contains(number) else { return nil }
        return number
    }

    private func apply() {
        guard let validEntry else { return }
        value = validEntry
        editing = false
    }

    private func editor(unit: String) -> some View {
        let valid = validEntry != nil
        return VStack(alignment: .leading, spacing: 10) {
            Text(title).font(.headline)
            HStack {
                TextField(title, text: $entry).labelsHidden()
                    .textFieldStyle(.roundedBorder)
                    .onSubmit(apply)
                Text(unit)
            }
            Text("可输入范围 \(range.lowerBound)–\(range.upperBound)")
                .font(.caption)
                .foregroundStyle(valid ? AppPalette.slate : AppPalette.red)
            HStack {
                Spacer()
                Button("取消") { editing = false }.keyboardShortcut(.cancelAction)
                Button("确定", action: apply)
                    .keyboardShortcut(.defaultAction)
                    .disabled(!valid)
            }
        }
        .padding(16)
        .frame(width: 236)
    }
}
