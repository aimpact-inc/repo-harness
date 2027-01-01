import { colorScheme, mount, signal, Text, token, View } from "nsh";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Item,
  ItemContent,
  ItemTitle,
  ProgressSegments,
  Select,
  Sidebar,
  SidebarGroup,
  SidebarGroupLabel,
  Switch,
  Tabs,
  TabsList,
  TabsTrigger,
} from "./index";

/**
 * The kit's theme fixture (app/ui/README.md § Tokens): it shows every token the kit and the app read, resolved in the
 * appearance shown, and one of each variant the theme test measures. It imports the kit only.
 */
const SNAPSHOT_TOKENS = [
  "radius",
  "background",
  "foreground",
  "card",
  "card-foreground",
  "popover",
  "popover-foreground",
  "primary",
  "primary-foreground",
  "secondary",
  "secondary-foreground",
  "muted",
  "muted-foreground",
  "accent",
  "accent-foreground",
  "destructive",
  "destructive-foreground",
  "border",
  "input",
  "ring",
  "sidebar",
  "sidebar-foreground",
  "sidebar-primary",
  "sidebar-primary-foreground",
  "sidebar-accent",
  "sidebar-accent-foreground",
  "sidebar-border",
  "success",
  "success-text",
  "warning",
  "warning-text",
  "danger-text",
  "info",
  "info-text",
  "rh-accent",
  "brand-text",
  "rh-accent-tint",
  "memo",
  "memo-fold",
  "memo-foreground",
  "link",
] as const;

function tokenSnapshot(): string {
  const tokens: Record<string, string | number> = {};
  for (const name of SNAPSHOT_TOKENS) tokens[name] = token(name);
  return JSON.stringify({ colorScheme: colorScheme(), tokens });
}

const switchOn = signal(false);
const tab = signal("a");

mount(() => (
  <View testID="theme-root" class="flex-1 gap-3 bg-background p-4">
    <Text testID="token-snapshot">{tokenSnapshot()}</Text>

    <View class="flex-row flex-wrap gap-2">
      <Button testID="btn-default">Default</Button>
      <Button testID="btn-secondary" variant="secondary">Secondary</Button>
      <Button testID="btn-outline" variant="outline">Outline</Button>
      <Button testID="btn-ghost" variant="ghost">Ghost</Button>
      <Button testID="btn-destructive" variant="destructive">Destructive</Button>
      <Button testID="btn-default-selected" selected>Selected Default</Button>
      <Button testID="btn-destructive-selected" variant="destructive" selected>Selected Destructive</Button>
      <Button testID="btn-outline-selected" variant="outline" selected>Selected Outline</Button>
      <Button testID="btn-link" variant="link">Link</Button>
      <Button testID="btn-link-selected" variant="link" selected>Selected Link</Button>
      <Button testID="btn-overlay-selected" variant="overlay" selected>Overlay</Button>
      <Button testID="btn-link-role" variant="link" role="link">Opens a page</Button>
      <Button testID="btn-sm" size="sm">Small</Button>
      <Button testID="btn-lg" size="lg">Large</Button>
    </View>

    <View class="flex-row flex-wrap gap-2">
      <Badge testID="badge-default">Default</Badge>
      <Badge testID="badge-secondary" variant="secondary">Secondary</Badge>
      <Badge testID="badge-outline" variant="outline">Outline</Badge>
      <Badge testID="badge-destructive" variant="destructive">Destructive</Badge>
      <Badge testID="badge-success" variant="success">Success</Badge>
      <Badge testID="badge-warning" variant="warning">Warning</Badge>
      <Badge testID="badge-danger" variant="danger">Danger</Badge>
      <Badge testID="badge-info" variant="info">Info</Badge>
    </View>

    <View testID="picture" class="flex-row flex-wrap gap-2 bg-warning p-2">
      <Badge testID="badge-warning-picture" variant="warning" overPicture>Warning on a picture</Badge>
      <Badge testID="badge-outline-picture" variant="outline" overPicture>Outline on a picture</Badge>
    </View>

    <Card testID="item-card">
      <Item testID="item-static" size="sm">
        <ItemContent>
          <ItemTitle wrap>Static row</ItemTitle>
        </ItemContent>
      </Item>
    </Card>

    <Item testID="item-selected" selected onPress={() => {}}>
      <Badge testID="badge-on-selected" variant="outline">+2</Badge>
    </Item>

    <Card testID="wash-card">
      <Item testID="item-wash" variant="outline" onPress={() => {}}>
        <Badge testID="badge-on-wash" variant="warning">Unpromoted</Badge>
        <Button testID="btn-link-on-wash" variant="link" role="link">Merged PR</Button>
      </Item>
    </Card>

    <Select testID="select" accessibilityLabel="Select" items={[{ value: "a", title: "A" }]} defaultValue="a" />

    <ProgressSegments
      testID="segments"
      class="w-40"
      segments={[
        { value: 3, variant: "success" },
        { value: 0, variant: "warning" },
        { value: 1, variant: "danger" },
      ]}
    />

    <Tabs value={tab()} onValueChange={(next) => tab.set(next)}>
      <TabsList testID="tabs" accessibilityLabel="Tabs">
        <TabsTrigger testID="tab-a" value="a">First</TabsTrigger>
        <TabsTrigger testID="tab-b" value="b">Second</TabsTrigger>
      </TabsList>
    </Tabs>

    <Switch testID="switch" checked={switchOn()} accessibilityLabel="Switch" onChange={(next) => switchOn.set(next)} />
    <Badge testID="badge-live">{switchOn() ? "Badge on" : "Badge off"}</Badge>
    <Button testID="btn-live" variant="outline">{switchOn() ? "Button on" : "Button off"}</Button>

    <Card testID="card">
      <CardHeader>
        <CardTitle>Card</CardTitle>
      </CardHeader>
      <CardContent>
        <Input testID="cjk-input" accessibilityLabel="CJK" placeholder="CJK" />
        <Input testID="mono-input" mono accessibilityLabel="Model" placeholder="model-id" />
      </CardContent>
    </Card>

    <Alert testID="alert-destructive" variant="destructive">
      <AlertTitle>Alert Title</AlertTitle>
      <AlertDescription>Alert description</AlertDescription>
    </Alert>

    <View class="h-12">
      <Sidebar testID="sidebar">
        <SidebarGroup>
          <SidebarGroupLabel>Section</SidebarGroupLabel>
        </SidebarGroup>
      </Sidebar>
    </View>
  </View>
));
