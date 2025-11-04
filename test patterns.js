// Generate all three-digit patterns from 000* to 999*
  /**generatePatterns() {
    const patterns = [];
    for (let i = 0; i <= 999; i++) {
      const pattern = i.toString().padStart(3, '0') + '*';
      patterns.push(pattern);
    }
    return patterns;
  }
**/
//function for testing with limited patterns
 generatePatterns() {
  const patterns = [];
  for (let i = 0; i < 5; i++) {
    const randomNum = Math.floor(Math.random() * 556); // 0–555 inclusive
    const pattern = randomNum.toString().padStart(3, '0') + '*';
    patterns.push(pattern);
  }