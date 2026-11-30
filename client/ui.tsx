import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Pressable, Text, TextInput, View, type TextInputProps } from "react-native";

export function Label({ theme, children, muted = false, strong = false }: {
  theme: PluginSurfaceProps["theme"];
  children: ReactNode;
  muted?: boolean;
  strong?: boolean;
}) {
  return <Text style={{ color: muted ? theme.colors.foregroundMuted : theme.colors.foreground, fontSize: 14, fontWeight: strong ? "600" : "400" }}>{children}</Text>;
}

export function Action({ theme, title, onPress, selected, disabled, danger }: {
  theme: PluginSurfaceProps["theme"];
  title: string;
  onPress(): void;
  selected?: boolean;
  disabled?: boolean;
  danger?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: Boolean(selected), disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 36, justifyContent: "center", paddingHorizontal: 12, paddingVertical: 7,
        borderRadius: 7, borderWidth: 1, opacity: disabled ? 0.5 : 1,
        borderColor: selected ? theme.colors.accent : theme.colors.border,
        backgroundColor: selected || pressed ? theme.colors.surface2 : theme.colors.surface1,
      })}
    >
      <Text style={{ color: danger ? theme.colors.statusDanger : theme.colors.foreground, fontSize: 13, fontWeight: "500" }}>{title}</Text>
    </Pressable>
  );
}

export function Field({ theme, label, multiline, ...props }: TextInputProps & { theme: PluginSurfaceProps["theme"]; label: string }) {
  return (
    <View style={{ gap: 4 }}>
      <Label theme={theme} muted>{label}</Label>
      <TextInput
        {...props}
        accessibilityLabel={label}
        multiline={multiline}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{
          borderWidth: 1, borderColor: theme.colors.border, borderRadius: 7, padding: 8,
          backgroundColor: theme.colors.surface0, color: theme.colors.foreground,
          minHeight: multiline ? 88 : 36, textAlignVertical: multiline ? "top" : "center", fontSize: 14,
        }}
      />
    </View>
  );
}

export function Row({ children }: { children: ReactNode }) {
  return <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>{children}</View>;
}

export function Box({ theme, children }: { theme: PluginSurfaceProps["theme"]; children: ReactNode }) {
  return <View style={{ padding: 12, gap: 10, borderWidth: 1, borderColor: theme.colors.border, borderRadius: 8, backgroundColor: theme.colors.surface1 }}>{children}</View>;
}

export function newId(): string {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (letter) => {
    const value = Math.floor(Math.random() * 16);
    return (letter === "x" ? value : ((value & 3) | 8)).toString(16);
  });
}

export const statusText: Record<string, string> = {
  pending: "排队", dispatching: "正在派发", running: "运行中", passed: "通过",
  failed: "失败", skipped: "跳过", review: "待核对", paused: "已暂停", completed: "完成",
  approval: "待审批", starting: "准备启动", waiting: "等待外部收据", canceling: "正在取消", historical: "历史记录",
  canceled: "已取消", timed_out: "超时", interrupted: "已中断", unobserved: "进程状态待核对",
};

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
