// Generates attributed-bodies.json using macOS's own NSArchiver, so the blobs
// are real encodings of invented text. Run from the repo root:
//   clang -framework Foundation test/fixtures/generate-attributed-bodies.m \
//     -o /tmp/generate-bodies && /tmp/generate-bodies \
//     > test/fixtures/attributed-bodies.json && npm run format
#import <Foundation/Foundation.h>
#pragma clang diagnostic ignored "-Wdeprecated-declarations"

static NSString *repeat(NSString *character, NSUInteger count) {
  return [@"" stringByPaddingToLength:count
                           withString:character
                      startingAtIndex:0];
}

int main(void) {
  @autoreleasepool {
    NSDictionary *texts = @{
      @"ascii" : @"Lunch at noon?",
      @"emoji" : @"Caf\u00e9 \U0001F32E \U0001F44D\U0001F3FD",
      @"attachment" : @"\uFFFCLook at this",
      @"len127" : repeat(@"a", 127),
      @"len128" : repeat(@"b", 128),
    };
    NSMutableDictionary *output = [NSMutableDictionary new];
    for (NSString *key in texts) {
      for (Class class in
           @[ NSAttributedString.class, NSMutableAttributedString.class ]) {
        id value = [[class alloc]
            initWithString:texts[key]
                attributes:@{@"__kIMMessagePartAttributeName" : @0}];
        NSString *suffix =
            class == NSAttributedString.class ? @"" : @"_mutable";
        output[[key stringByAppendingString:suffix]] =
            [[NSArchiver archivedDataWithRootObject:value]
                base64EncodedStringWithOptions:0];
      }
    }
    NSData *json =
        [NSJSONSerialization dataWithJSONObject:output
                                        options:NSJSONWritingSortedKeys
                                          error:nil];
    fwrite(json.bytes, 1, json.length, stdout);
  }
  return 0;
}
