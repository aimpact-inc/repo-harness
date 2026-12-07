import { mount, signal, Text, View } from "nsh";
import {
  Button,
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSub,
  Select,
  Sheet,
  SheetHeader,
  SheetTitle,
} from "./index";

/**
 * The kit's overlays for the screen-reader test (overlays.test.tsx): a `Dialog`, a `Sheet`, a controlled and an
 * uncontrolled `Select`, and a `DropdownMenu` with submenus, each opened from a button. It imports the kit only.
 */
const dialogOpen = signal(false);
const sheetOpen = signal(false);
const choice = signal<string | null>("a");
const chosen = signal("");

mount(() => (
  <View testID="overlays-root" class="flex-1 gap-3 bg-background p-6">
    <Button testID="open-dialog" onPress={() => dialogOpen.set(true)}>Open dialog</Button>
    <Button testID="open-sheet" onPress={() => sheetOpen.set(true)}>Open sheet</Button>
    <Select
      testID="demo-select"
      accessibilityLabel="Fruit"
      items={[
        { value: "a", title: "Apple" },
        { value: "b", title: "Banana" },
      ]}
      value={choice()}
      onValueChange={(next) => choice.set(next)}
    />
    <Select
      testID="free-select"
      accessibilityLabel="Color"
      items={[
        { value: "r", title: "Red" },
        { value: "g", title: "Green" },
      ]}
      defaultValue="r"
    />
    <DropdownMenu
      testID="demo-menu"
      trigger={<Button testID="open-menu" accessibilityLabel="Menu">Menu</Button>}
    >
      <DropdownMenuSub testID="demo-sub-file" label="File">
        <DropdownMenuItem testID="demo-new" onSelect={() => chosen.set("new")}>New</DropdownMenuItem>
      </DropdownMenuSub>
      <DropdownMenuItem testID="demo-rename" onSelect={() => dialogOpen.set(true)}>Rename…</DropdownMenuItem>
      <DropdownMenuSub testID="demo-sub-view" label="View">
        <DropdownMenuItem testID="demo-zoom" onSelect={() => chosen.set("zoom")}>Zoom</DropdownMenuItem>
      </DropdownMenuSub>
    </DropdownMenu>
    <Text testID="chosen" class="text-sm text-foreground">{`Chosen: ${chosen()}`}</Text>

    <Dialog testID="demo-dialog" open={dialogOpen()} onOpenChange={(open) => dialogOpen.set(open)}>
      <DialogHeader>
        <DialogTitle>Rename</DialogTitle>
        <DialogDescription>Give it a new name.</DialogDescription>
      </DialogHeader>
    </Dialog>
    <Sheet testID="demo-sheet" open={sheetOpen()} accessibilityLabel="Details" onOpenChange={(open) => sheetOpen.set(open)}>
      <SheetHeader>
        <SheetTitle>Details</SheetTitle>
      </SheetHeader>
    </Sheet>
  </View>
));
